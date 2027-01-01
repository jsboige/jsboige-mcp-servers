#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored for jsboige-mcp-servers #1927 on the harness base @
# 7a09e1caec22441d9402ab25a222206c8905bfe1; grain 3 (the draft door).
# -----------------------------------------------------------------------------
"""Replay the mutation recipes of the draft tests.

usage: python -X utf8 -I mutation_nb_coder_spec_draft.py <nb_coder dir> <scratch dir>

Each recipe changes ONE deliberate point of the draft door (or of the shared
composer it reads) in a COPY of the files, runs the test named for it against
that copy, and restores the copy. The recipe is KILLED when that test fails.
A recipe is a misuse when its target is not found exactly once: the code moved
and the recipe must follow. Survival is proven by a PASSED line for the selected
test, never by a summary count: `1 passed` can belong to another test, and
pytest exits 0 on a skip, a collected-only run or a deselected case.

Nothing under <nb_coder dir> is written; the scratch directory must be outside
it (not inside a checkout is safest). Every run is bounded: a run that does not
end is reported `timeout` and its process tree is killed.

Exit status: 0 every recipe killed; 1 otherwise; 2 misuse (arguments, missing
file, recipe target, unmutated copy that does not pass). A recipe whose test
cannot run (`errored`) is neither a kill nor a survival: read its trace.

Artifacts, under <scratch dir>: mutation-tree/ (the copy), mutation-traces/<id>.txt
(the pytest output of each recipe) and mutation.json.
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from xml.etree import ElementTree

SPEC = 'nb_coder_spec.py'
COMPOSER = 'nb_coder_blank_spec.py'
TEST = 'test_nb_coder_spec_draft.py'
# The composer loads the front-matter reader BY PATH, from its own folder: a copy that does not
# carry it cannot render a page, and the baseline would fail before any recipe runs.
FRONT_MATTER = 'nb_coder_front_matter.py'
# ms#2132: the data-read rules of the composer live in their own test file; a recipe that names
# one of its tests carries the file in front of it ("<file>::<test>").
DATA_READS_TEST = 'test_nb_coder_blank_spec_data_reads.py'
FILES = (SPEC, COMPOSER, TEST, FRONT_MATTER, DATA_READS_TEST)
BOUND = 240                                      # seconds per run; one test function takes seconds
BASELINE_BOUND = 600

BATCH = ("proc = subprocess.Popen(['git', '-C', self.repo, 'cat-file', '--batch'],\n"
         "                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)")

# (id, file, text to replace, replacement, test that must fail)
RECIPES = [
    ('M1', COMPOSER, 'for i, c in code_cells(nb):\n        lines =',
     'for i, c in code_cells(nb):\n        if not cell_source(c).strip():\n            continue\n        lines =',
     'test_shape'),
    ('M2', SPEC, 'f.write(page)', "f.write(page.decode('utf-8').encode('latin-1', 'replace'))",
     'test_receipt_and_out'),
    ('M3', SPEC, "datetime.fromtimestamp(int(timestamp), timezone.utc).strftime('%d/%m')",
     "datetime.now(timezone.utc).strftime('%d/%m')", 'test_purity'),
    ('M4', SPEC, 'render_draft(args.repo, resolved, entry)', 'render_draft(args.repo, args.ref, entry)',
     'test_purity'),
    ('M5', SPEC, "'target', 'objet'):", "'target'):", 'test_refusals'),
    ('M6', COMPOSER, 'return sorted(PurePosixPath(n).name for n in names',
     'return list(PurePosixPath(n).name for n in names', 'test_byte_identity'),
    ('M7', SPEC, 'ok = digest == expected', 'ok = True', 'test_reference_control'),
    ('M8', SPEC, "if notebook_language(nb) != 'python':", 'if False:', 'test_source_refusals'),
    ('M9', SPEC, 'if source in pairs:', 'if False:', 'test_source_refusals'),
    ('M10', SPEC, "if object_type(twin) == 'file':", 'if False:', 'test_source_refusals'),
    ('M11', SPEC, ".replace('\\r\\n', '\\n').replace('\\r', '\\n')", '', 'test_lf'),
    ('M12', SPEC, 'if unknown:', 'if False:', 'test_entry_shapes'),
    ('M13', SPEC, "entry.get('date') or datetime.fromtimestamp", 'datetime.fromtimestamp', 'test_draft_date'),
    ('M14', SPEC, "print(f'draft: cannot resolve ref {args.ref!r}', file=sys.stderr)\n                return 1",
     'raise', 'test_bad_ref'),
    ('M15', SPEC, "print(f'draft: --out {args.out}: {exc.strerror or type(exc).__name__}', file=sys.stderr)\n"
     '            return 1', 'raise', 'test_out_write_failure'),
    ('M16', SPEC, 'os.replace(temp, out)', 'open(out, "wb").write(open(temp, "rb").read())', 'test_out_atomic'),
    ('M17', SPEC, BATCH,
     BATCH + "\n                raise subprocess.CalledProcessError(7, 'registry fiche batch')",
     'test_registry_alias'),
    ('M18', SPEC, 'proc.stdin.close()', 'pass', 'test_registry_batch_frame'),
    ('M19', SPEC, 'if proc.stdout.read(1):', 'if False:', 'test_registry_batch_frame'),
    ('M20', SPEC, 'if proc.wait():', 'if False:', 'test_registry_batch_frame'),
    ('M21', SPEC, 'if len(data) != int(size):', 'if False:', 'test_registry_batch_frame'),
    ('M22', SPEC, "if kind != 'blob':", 'if False:', 'test_registry_batch_frame'),
    ('M23', SPEC, 'if len(parts) != 3:', 'if False:', 'test_registry_batch_failure_after_listing'),
    ('M24', SPEC, BATCH, BATCH.replace(', stderr=subprocess.PIPE)', ')'),
     'test_registry_corrupt_object_leaks_no_git_line'),
    ('M25', SPEC, "if kind == b'blob' and mode != b'120000' and is_fiche(path):",
     "if mode != b'120000' and is_fiche(path):", 'test_registry_non_fiche_entry_is_ignored'),
    ('M26', SPEC, "if kind == b'blob' and mode != b'120000' and is_fiche(path):",
     "if kind == b'blob' and is_fiche(path):", 'test_registry_non_fiche_entry_is_ignored'),
    ('M27', SPEC, "if not tree.exists(REGISTRY.rstrip('/')):", 'if False:', 'test_registry_absent_directory'),
    ('M28', SPEC, "[1].decode('utf-8') == path", "[1].decode('utf-8') != path", 'test_registry_alias'),
    # M29 follows the code that moved: the fiche test is now a helper (is_fiche).
    ('M29', SPEC, 'path.startswith(REGISTRY) and path.endswith((".yaml", ".yml"))',
     'path.startswith(REGISTRY) and True',
     'test_registry_non_fiche_entry_is_ignored'),
    ('M30', SPEC, 'raise subprocess.CalledProcessError(result.returncode, operation)', 'pass',
     'test_git_failure_filtered'),
    ('M31', SPEC, "operation = next((a for a in args if not a.startswith('-')), 'git')", 'operation = args[0]',
     'test_no_host_path_in_diagnostics'),
    ('M32', SPEC, "or ':' in path or", 'or False or', 'test_drive_and_colon_paths_are_refused'),
    ('M33', SPEC, "'\\\\' in path or", 'False or', 'test_canonical_source'),
    ('M34', SPEC, 'any(ord(c) < 32 or ord(c) == 127 for c in path) or', 'False or', 'test_canonical_source'),
    ('M35', SPEC, "any(part in ('', '.', '..') for part in path.split('/')) or", 'False or',
     'test_canonical_source'),
    ('M36', SPEC, "(key == 'source' and not path.endswith('.ipynb'))", 'False', 'test_canonical_source'),
    ('M37', SPEC, "if _has_surrogate(value) or _has_surrogate(outputs) or _has_surrogate(cell.get('metadata')):",
     'if False:', 'test_surrogate_in_cell'),
    ('M38', SPEC, "                if any(0xD800 <= ord(c) <= 0xDFFF for c in item):\n                    raise bs.SpecError(",
     "                if False:\n                    raise bs.SpecError(",
     'test_entry_surrogate'),
    ('M39', SPEC, 'if len(shown) > 80:', 'if False:', 'test_long_value_is_abbreviated'),
    ('M40', SPEC, 'if len(shown) > 40:', 'if False:', 'test_long_value_is_abbreviated'),
    ('M41', SPEC, "if object_type(twin) == 'file':", 'if object_type(twin):',
     'test_twin_sibling_of_another_type_is_not_a_twin'),
    ('M42', SPEC, "if source_kind != 'file':", 'if False:', 'test_source_refusals'),
    ('M43', SPEC, 'if target_kind:', "if target_kind == 'file':", 'test_occupied_target_of_any_type'),
    ('M44', SPEC, "or _has_surrogate(outputs) or _has_surrogate(cell.get('metadata')):", 'or False or False:',
     'test_surrogate_in_cell'),
    ('M45', SPEC, 'if not isinstance(outputs, list) or not all(isinstance(o, dict) for o in outputs):',
     'if False:', 'test_malformed_cell'),
    ('M46', SPEC, "if not isinstance(value, str) and not (isinstance(value, list) "
     "and all(isinstance(s, str) for s in value)):", 'if False:', 'test_malformed_cell'),
    ('M47', SPEC, "if not isinstance(nb, dict) or not isinstance(nb.get('cells'), list) "
     "or any(not isinstance(c, dict) for c in nb['cells']):", 'if False:', 'test_source_refusals'),
    ('M48', SPEC, "git exit {exc.returncode})', file=sys.stderr)\n        return 2",
     "git exit {exc.returncode})', file=sys.stderr)\n        return 1", 'test_git_failure_filtered'),
    ('M49', SPEC, "except bs.SpecError as exc:\n        print(f'draft: {exc}', file=sys.stderr)\n        return 1",
     "except bs.SpecError as exc:\n        print(f'draft: {exc}', file=sys.stderr)\n        return 2",
     'test_refusals'),
    ('M50', SPEC, "proc.stdin.write(oid + b'\\n')", "proc.stdin.write(f'{self.ref}:{path}\\n'.encode('utf-8'))",
     'test_registry_newline_filename_uses_oid'),
    # M51 must still CONSUME the separator byte: with `if False:` the residual-byte check caught the
    # valid frames instead, and the wrong separators passed -- the opposite of the guard's purpose.
    ('M51', SPEC, "if proc.stdout.read(1) != b'\\n':", "if proc.stdout.read(1) and False:",
     'test_registry_batch_frame'),
    ('M52', SPEC, '        pending = [(value, key)]\n        while pending:', '        pending = []\n        while pending:',
     'test_entry_surrogate'),
    ('M53', SPEC, '        except RecursionError:\n            # The depth branch',
     '        except ValueError:\n            # The depth branch',
     'test_deep_entry_is_a_named_refusal'),
    ('M54', SPEC, '    except RecursionError:\n        # Even when', '    except ValueError:\n        # Even when',
     'test_deep_cell_is_a_named_refusal'),
    ('M55', SPEC, "JSON is nested too deeply', file=sys.stderr)\n            return 1",
     "JSON is nested too deeply', file=sys.stderr)\n            return 0",
     'test_deep_entry_is_a_named_refusal'),
    ('M56', SPEC, "if ancestor_kind != 'directory':", "if ancestor_kind != 'directory' and False:",
     'test_target_under_a_non_directory_is_a_named_refusal'),
    # The follow-up of review 6244417807: each new line carries the test that fails without it.
    # M57 keeps the door from ignoring an --entry again: only the single-option case tells `or` from `and`.
    ('M57', SPEC, "if args.command == 'draft' and args.reference and (args.entry is not None or args.out is not None):",
     "if args.command == 'draft' and args.reference and (args.entry is not None and args.out is not None):",
     'test_reference_rejects_ignored_options[--entry]'),
    ('M58', SPEC, "        print('draft: --reference cannot be combined with --entry or --out', file=sys.stderr)\n"
     "        return 1",
     "        print('draft: --reference cannot be combined with --entry or --out', file=sys.stderr)\n"
     "        return 0", 'test_reference_rejects_ignored_options[--out]'),
    ('M59', SPEC, "'draft: --reference cannot be combined with --entry or --out'", "'draft: refused'",
     'test_reference_rejects_ignored_options[--entry]'),
    # M60 is the change the review refused: a fiche that cannot be read is a batch failure (2), not a refusal (1).
    ('M60', SPEC, "            raise ValueError(f'cannot read registry fiche {ascii(path)}')",
     "            raise bs.SpecError(f'cannot read registry fiche {ascii(path)}')",
     'test_registry_non_utf8_is_exit_2_with_named_message'),
    ('M61', SPEC, "        operation = git_operation(exc.cmd)", "        operation = 'read'",
     'test_commit_date_read_failure_names_its_sub_command'),
    ('M62', SPEC, "    args = argv[3:] if argv[1:2] in (['-C'], ['-c']) else argv[1:]", "    args = argv[1:]",
     'test_git_operation_is_a_sub_command_never_an_option_or_a_path[timestamp]'),
    ('M63', SPEC, "argv[1:2] in (['-C'], ['-c'])", "argv[1:2] in (['-C'],)",
     'test_git_operation_is_a_sub_command_never_an_option_or_a_path[config]'),
    ('M64', SPEC, "argv[1:2] in (['-C'], ['-c'])", "argv[1:2] in (['-c'],)",
     'test_git_operation_is_a_sub_command_never_an_option_or_a_path[timestamp]'),
    ('M65', SPEC, "    if argv[:1] != ['git']:\n        argv = []", "    if False:\n        argv = []",
     'test_git_operation_is_a_sub_command_never_an_option_or_a_path[executable-by-path]'),
    ('M66', SPEC, "    argv = list(cmd) if isinstance(cmd, (list, tuple)) else []",
     "    argv = list(cmd) if isinstance(cmd, (object,)) else []",
     'test_git_operation_is_a_sub_command_never_an_option_or_a_path[not-a-sequence]'),
    ('M67', SPEC, "    if isinstance(cmd, str):\n        return cmd", "    if isinstance(cmd, str):\n        return 'git'",
     'test_git_operation_is_a_sub_command_never_an_option_or_a_path[named]'),
    ('M68', SPEC, "    return next((word for word in args if not word.startswith('-')), 'git')",
     "    return next((word for word in args if word.startswith('-')), 'git')",
     'test_git_operation_is_a_sub_command_never_an_option_or_a_path[timestamp]'),
    ('M69', SPEC, "    return next((word for word in args if not word.startswith('-')), 'git')",
     "    return next((word for word in args if not word.startswith('-')), 'read')",
     'test_git_operation_is_a_sub_command_never_an_option_or_a_path[no-argument]'),
    # M70 is the check the review left open and the registry rules out: comparing the target's name
    # to the source's would refuse 29 of the 557 registered pairs (README, draft section).
    ('M70', SPEC, "    source_kind = object_type(source)\n",
     "    if entry['target'] != twin:\n        raise bs.SpecError('target must match the conventional twin')\n"
     "    source_kind = object_type(source)\n",
     'test_target_may_differ_from_conventional_twin'),
    # M71..M82 — ms#2132: the data-read rules of the composer, one recipe per new branch.
    # Each one names the test that dies without the branch it removes.
    # M71 names the test whose ONLY detection is the reader call: a path built on Path() is
    # detected by another branch (M73), so the recipe would survive there.
    ('M71', COMPOSER, 'for m in READER_CALL.finditer(src):', 'for m in ():',
     'test_nb_coder_blank_spec_data_reads.py::test_the_bullet_names_the_cell_the_name_and_the_resolution'),
    ('M72', COMPOSER, 'if name in found or any(name in w for w in writes):', 'if name in found:',
     'test_nb_coder_blank_spec_data_reads.py::test_a_write_is_not_a_read'),
    ('M73', COMPOSER, 'for name, base in _path_chains(src):', 'for name, base in ():',
     'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_its_own_is_read_too'),
    ('M74', COMPOSER, 'for literal, var in _var_chains(src):', 'for literal, var in ():',
     'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_built_on_a_variable_is_named_and_never_refused'),
    # M75 removes the refusal of ms#2132; M76 extends it to the folders of data, that the series
    # builds at run time and that must never refuse the spec.
    ('M75', COMPOSER,
     'if not hits and r["resolution"] != "chemin absolu" and r["kind"] == "data":',
     'if not hits and r["resolution"] != "chemin absolu" and r["kind"] == "data" and False:',
     'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_file_is_not_on_the_ref_is_refused_at_the_door'),
    ('M76', COMPOSER,
     'if not hits and r["resolution"] != "chemin absolu" and r["kind"] == "data":',
     'if not hits and r["resolution"] != "chemin absolu":',
     'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_built_on_a_variable_is_named_and_never_refused'),
    ('M77', COMPOSER, 'where = ", ".join(f"`{f}/`" for f in r["folders"])', 'where = ""',
     'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_file_is_on_the_ref_names_the_folder_that_holds_it'),
    ('M78', COMPOSER, 'HORS du dossier de la cible ', 'dans le dossier de la cible ',
     'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M79', COMPOSER, 'if r["resolution"] == "chemin absolu":', 'if False:',
     'test_nb_coder_blank_spec_data_reads.py::test_an_absolute_read_is_named_absolute_and_is_not_refused'),
    ('M80', COMPOSER, 'if suffix in ASSET_EXT:', 'if False:',
     'test_nb_coder_blank_spec_data_reads.py::test_an_asset_is_named_and_never_refused'),
    ('M81', COMPOSER, 'if basename in text:', 'if False:',
     'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_built_on_a_variable_is_named_and_never_refused'),
    ('M82', COMPOSER, '("relatif au dossier du carnet" if base is None else _resolution(name, src))',
     '("relatif au répertoire courant" if base is None else _resolution(name, src))',
     'test_nb_coder_blank_spec_data_reads.py::test_a_path_relative_to_the_notebook_folder_says_so'),
    ('M83', COMPOSER, 'if "__file__" in text:\n        return "relatif au dossier du carnet"',
     'if "__file__" in text:\n        return "relatif au répertoire courant"',
     'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_argument_carries_the_notebook_folder_says_so'),
]


def kill_tree(process):
    """Kill the test process AND its children: a hung door under test must not outlive the recipe."""
    if os.name == 'nt' and shutil.which('taskkill'):
        subprocess.run(['taskkill', '/F', '/T', '/PID', str(process.pid)], capture_output=True, timeout=30)
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except OSError:
            process.kill()


def run_bounded(command, cwd, env, bound):
    """Run one pytest invocation; `(code, log)` or `(None, log)` when the bound was hit."""
    process = subprocess.Popen(command, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               start_new_session=os.name != 'nt')
    try:
        out, err = process.communicate(timeout=bound)
    except subprocess.TimeoutExpired:
        kill_tree(process)
        try:
            out, err = process.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            process.kill()
            out, err = process.communicate(timeout=30)
        return None, (out + err).decode('utf-8', 'replace')
    return process.returncode, (out + err).decode('utf-8', 'replace')


ANSI = re.compile(chr(27) + chr(92) + '[[0-9;]*[A-Za-z]')   # colour is not part of a status


def xpassed(log, expected_test):
    """True when the SELECTED test printed XPASS.

    pytest's JUnit writer records a non-strict xfail that passed as an ordinary testcase with no
    child element: the report alone cannot tell an xpass from a pass. The `-v` line can, and this
    guard only ever moves a survival down to `errored`, so a missed xpass costs a false alarm
    rather than a hidden defect.
    """
    pattern = r'(?m)^\S*::' + re.escape(expected_test) + r'(\[.*)? XPASS\b'
    return re.search(pattern, ANSI.sub('', log)) is not None


def verdict(code, log, expected_test=None, report_xml=None):
    """Classify one run from pytest's JUnit report: the selected test is an ELEMENT, never a substring.

    Reading the human output was unwinnable: pytest exits 0 on a skip, on `--collect-only`, on a
    deselected case, and a parameter may even be named `PASSED`. The JUnit report separates the node
    id from its status, and a test that did not run has no element of its own.
    """
    report = {'failed_tests': [], 'errored_tests': []}
    if code is None:
        return 'timeout', report
    if code not in (0, 1) or 'ERROR collecting' in log:
        return 'misuse', report
    if not expected_test:
        return 'misuse', report
    try:
        root = ElementTree.fromstring(report_xml or '')
    except ElementTree.ParseError:
        report['not_run'] = ['no readable JUnit report']
        return 'errored', report
    cases = [case for case in root.iter('testcase')
             if case.get('name') == expected_test or (case.get('name') or '').startswith(expected_test + '[')]
    if not cases:
        report['not_run'] = ['the selected test is absent from the JUnit report']
        return 'errored', report
    outcomes = [(child.tag, case.get('name'), child.get('type') or '', child.get('message') or '')
                for case in cases for child in case if child.tag in ('failure', 'error', 'skipped')]
    bad = [item for item in outcomes if item[0] in ('failure', 'error')]
    if bad:
        report['failed_tests'] = [f'{name}: {tag} {message[:120]}' for tag, name, _, message in bad]
        report['by'] = ('assertion' if any('assert' in (kind + message).lower() for _, _, kind, message in bad)
                        else 'error')
        return 'killed', report
    skipped = [item for item in outcomes if item[0] == 'skipped']
    if skipped:
        report['not_run'] = [f'{name}: skipped {message[:120]}' for _, name, _, message in skipped]
        return 'errored', report
    if xpassed(log, expected_test):
        # A non-strict xfail that passes is serialised as an ordinary testcase: the report cannot tell
        # it from a real pass, so the run's own `-v` line decides, and only downward (survival -> errored).
        report['not_run'] = ['the selected test xpassed']
        return 'errored', report
    return 'survived', report


def classifier_selftest():
    """The classifier decides every recipe's fate: pin its boundaries before replaying anything.

    Each past mistake turned a real kill into `errored`, or a non-pass into `survived`. Both read as
    a healthy campaign while hiding a live defect, so each boundary is a case here.
    """
    def report(name, kind=None, message='assert 0 == 1', label='AssertionError'):
        child = f'<{kind} message="{message}" type="{label}"/>' if kind else ''
        return f'<testsuites><testsuite><testcase classname="t" name="{name}">{child}</testcase></testsuite></testsuites>'
    def report_case(expected, code, xml, log=''):
        return (expected, code, xml, log)
    cases = [
        report_case('killed', 1, report('test_x', 'failure')),                  # the selected test failed
        report_case('killed', 1, report('test_x[wrong]', 'error', label='RuntimeError')),
        report_case('survived', 0, report('test_x')),                           # it ran and passed
        report_case('errored', 0, report('other')),                             # another test ran
        report_case('errored', 0, report('test_x_extra')),                      # prefix sibling
        report_case('errored', 0, report('test_x[PASSED]', 'skipped', 'xfail', 'pytest.xfail')),
        report_case('errored', 0, report('test_x', 'skipped', 'git absent', 'pytest.skip')),
        report_case('errored', 0, report('test_x', 'skipped', 'xfail', 'pytest.xfail')),
        report_case('errored', 0, ''),                                          # --collect-only
        report_case('errored', 0, 'not xml'),                                   # unreadable report
        # A non-strict xfail that passes leaves no element of its own: only the run's line says XPASS.
        report_case('errored', 0, report('test_x'), 't.py::test_x XPASS'),
        report_case('survived', 0, report('test_x'), 't.py::test_x PASSED'),
        report_case('survived', 0, report('test_x'), 't.py::test_x[PASSED] PASSED'),
        report_case('errored', 0, report('test_x'), 't.py::test_x[a]b] XPASS'),   # an id may carry ']'
        report_case('errored', 0, report('test_x'), 't.py::test_x ' + chr(27) + '[32mXPASS' + chr(27) + '[0m'),
        report_case('survived', 0, report('test_x'), 't.py::test_x_extra PASSED'),  # a sibling's line
        report_case('survived', 0, report('test_x'), 't.py::test_x[a]b] PASSED'),
        report_case('survived', 0, report('test_x'), 't.py::test_x PASSED' + chr(10) + 't.py::test_other XPASS'),
    ]
    # Every case selects the same test name; only the report and the run's lines vary.
    return all(verdict(code, log, 'test_x', xml)[0] == expected for expected, code, xml, log in cases)


def main(argv):
    if len(argv) != 2:
        print(__doc__)
        return 2
    if not classifier_selftest():
        print('misuse: the verdict classifier failed its own cases')
        return 2
    harness, work = Path(argv[0]).resolve(), Path(argv[1]).resolve()
    if work == harness or harness in work.parents:
        print('misuse: the scratch directory must be outside the harness directory')
        return 2
    missing = [name for name in FILES if not (harness / name).is_file()]
    if missing:
        print(f'misuse: not found under {harness}: {missing}')
        return 2
    # An xpass has no element of its own in the JUnit report: a corpus that can produce one is
    # refused rather than measured, so no recipe is read as a survival it did not earn.
    marked = [name for name in FILES if 'xfail' in (harness / name).read_text(encoding='utf-8', errors='replace')]
    if marked:
        print(f'misuse: {marked} mention xfail; an xpass is not visible in the JUnit report')
        return 2
    tree = work / 'mutation-tree'
    traces = work / 'mutation-traces'
    temporary = work / 'tmp'                       # pytest's --basetemp needs an existing parent
    for folder in (tree, traces, temporary):
        folder.mkdir(parents=True, exist_ok=True)
    for name in FILES:
        shutil.copyfile(harness / name, tree / name)
    # An isolated configuration: no parent project setting reaches the copy.
    # `xfail_strict` turns a non-strict xfail that passes into a FAILURE, so its JUnit report
    # carries the `<failure>` the classifier reads; the XPASS guard covers an explicit strict=False.
    (tree / 'pytest.ini').write_text('[pytest]' + chr(10) + 'xfail_strict = true' + chr(10),
                                     encoding='utf-8', newline=chr(10))
    env = dict(os.environ, PYTHONPATH=str(tree), PYTHONDONTWRITEBYTECODE='1')
    # Inherited colour variables would wrap `XPASS` in ANSI codes and blind the guard.
    env.update(PY_COLORS='0', NO_COLOR='1', TERM='dumb')
    # The campaign must measure the copy, not the caller's pytest options: `PYTEST_ADDOPTS=--collect-only`
    # or `PYTEST_PLUGINS` can substitute another test and still print `1 passed`.
    for name in ('PYTEST_ADDOPTS', 'PYTEST_PLUGINS', 'PYTEST_DEBUG'):
        env.pop(name, None)
    # `-v` prints one line per test: survival is then proven on the SELECTED test, not on a summary.
    pytest = [sys.executable, '-X', 'utf8', '-B', '-m', 'pytest', '-v', '-p', 'no:cacheprovider', '--tb=short',
              '-c', str(tree / 'pytest.ini'), '--rootdir', str(tree)]

    baseline_xml = work / 'BASELINE.xml'
    code, log = run_bounded([*pytest, str(tree / TEST), str(tree / DATA_READS_TEST),
                              '--junit-xml', str(baseline_xml)],
                            work, env, BASELINE_BOUND)
    if code != 0:
        (traces / 'BASELINE.txt').write_text(log, encoding='utf-8', newline='\n')
        print('misuse: the unmutated copy does not pass (mutation-traces/BASELINE.txt)')
        return 2

    report = {}
    misuse = False
    for key, name, old, new, test in RECIPES:
        path = tree / name
        original = path.read_text(encoding='utf-8')
        found = original.count(old)
        if found != 1:
            report[key] = {'test': test, 'verdict': 'misuse', 'reason': f'target found {found} times in {name}'}
            misuse = True
            print(f'{key:<4} MISUSE   {test}  (target found {found} times in {name})')
            continue
        changed = original.replace(old, new)
        try:
            compile(changed, name, 'exec')
        except SyntaxError as exc:
            report[key] = {'test': test, 'verdict': 'misuse', 'reason': f'mutant does not compile: {exc}'}
            misuse = True
            print(f'{key:<4} MISUSE   {test}  (mutant does not compile)')
            continue
        path.write_text(changed, encoding='utf-8', newline='\n')
        # A recipe names its test, and the file that holds it when it is not the door's own file.
        test_file, separator, test_name = test.partition('::')
        if not separator:
            test_file, test_name = TEST, test
        try:
            report_xml = traces / (key + '.xml')
            code, log = run_bounded([*pytest, f'{tree / test_file}::{test_name}',
                                     '--basetemp', str(temporary / key),
                                     '--junit-xml', str(report_xml)], work, env, BOUND)
        finally:
            path.write_text(original, encoding='utf-8', newline='\n')
        (traces / (key + '.txt')).write_text(log, encoding='utf-8', newline='\n')
        try:
            report_xml_text = report_xml.read_text(encoding='utf-8')
        except OSError:
            report_xml_text = ''
        state, detail = verdict(code, log, test_name, report_xml_text)
        report[key] = {'test': test, 'verdict': state, **detail}
        print(f"{key:<4} {state.upper():<8} {test}" + (f"  ({detail['by']})" if state == 'killed' else ''))
    (work / 'mutation.json').write_text(json.dumps(report, indent=2), encoding='utf-8', newline='\n')
    counts = {state: sum(item['verdict'] == state for item in report.values())
              for state in ('killed', 'survived', 'errored', 'timeout', 'misuse')}
    print(f"{counts['killed']}/{len(RECIPES)} killed; survived {counts['survived']}; "
          f"errored {counts['errored']}; timeout {counts['timeout']}; misuse {counts['misuse']}")
    if misuse:
        return 2
    return int(counts['killed'] != len(RECIPES))


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
