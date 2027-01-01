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
    # M71..M230 — ms#2132: the data-read rules of the composer, one recipe per branch of the
    # reading. Each names the test that dies without the branch it removes; a target is a text
    # found exactly once in the composer (the campaign refuses any other count).
    ('M71', COMPOSER, 'WRITE_MODE = re.compile(r"[wax+]")',      'WRITE_MODE = re.compile(r"[w]")',
          'test_nb_coder_blank_spec_data_reads.py::test_open_in_write_mode_is_a_write'),
    ('M72', COMPOSER, 'OPENER = frozenset({"open", "File", "HDFStore"})',      'OPENER = frozenset({"open", "File"})',
          'test_nb_coder_blank_spec_data_reads.py::test_a_reader_is_known_by_its_name'),
    ('M73', COMPOSER, 'OPENER = frozenset({"open", "File", "HDFStore"})',      'OPENER = frozenset({"File", "HDFStore"})',
          'test_nb_coder_blank_spec_data_reads.py::test_open_in_read_mode_is_a_read'),
    ('M74', COMPOSER, 'READ_METHOD = frozenset({"read_text", "read_bytes"})',      'READ_METHOD = frozenset()',
          'test_nb_coder_blank_spec_data_reads.py::test_a_reader_is_known_by_its_name'),
    ('M75', COMPOSER, '"write_bytes", "mkdir", "makedirs", "to_csv"',      '"write_bytes", "to_csv"',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_the_notebook_creates_is_not_a_read'),
    ('M76', COMPOSER, '"makedirs", "to_csv", "to_json"',      '"makedirs", "to_json"',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_written_by_a_method_is_not_a_read'),
    ('M77', COMPOSER, 'LIST_NAME = frozenset({"glob", "rglob", "iterdir", "listdir", "scandir", "walk"})',      'LIST_NAME = frozenset({"glob", "rglob", "iterdir", "scandir", "walk"})',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_listed_is_named'),
    ('M78', COMPOSER, 'SAME_PATH = frozenset({"resolve", "absolute", "expanduser", "as_posix", "abspath"})',      'SAME_PATH = frozenset({"absolute", "expanduser", "as_posix", "abspath"})',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_the_working_directory_says_so'),
    ('M79', COMPOSER, 'UP = frozenset({"parent", "dirname"})',      'UP = frozenset({"parent"})',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_taken_by_dirname_is_the_folder'),
    ('M80', COMPOSER, '".xls", ".npy", ".npz", ".pkl",',      '".xls", ".npz", ".pkl",',
          'test_nb_coder_blank_spec_data_reads.py::test_a_reader_is_known_by_its_name'),
    ('M81', COMPOSER, '".yml", ".png", ".jpg", ".jpeg",',      '".yml", ".jpg", ".jpeg",',
          'test_nb_coder_blank_spec_data_reads.py::test_an_asset_is_named_and_never_refused'),
    ('M82', COMPOSER, 'DATA_FOLDER_HINTS = ("data", "trace", "corpus",',      'DATA_FOLDER_HINTS = ("data", "corpus",',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_listed_is_named'),
    ('M83', COMPOSER, 'if len(name) > 4096 or re.search(r"[\\x00-\\x1f]", name):',      'if len(name) > 40960 or re.search(r"[\\x00-\\x1f]", name):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_text_no_file_system_takes_as_a_name_names_nothing'),
    ('M84', COMPOSER, 'if len(name) > 4096 or re.search(r"[\\x00-\\x1f]", name):',      'if len(name) > 4096:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_text_no_file_system_takes_as_a_name_names_nothing'),
    ('M85', COMPOSER, '    if suffix in DATA_EXT:\n        return "data"',      '    if False:\n        return "data"',
          'test_nb_coder_blank_spec_data_reads.py::test_a_data_read_is_named_with_its_cell_and_its_resolution'),
    ('M86', COMPOSER, '    if suffix in ASSET_EXT:\n        return "asset"',      '    if False:\n        return "asset"',
          'test_nb_coder_blank_spec_data_reads.py::test_an_asset_is_named_and_never_refused'),
    ('M87', COMPOSER, '    if not suffix and any(h in name.lower() for h in DATA_FOLDER_HINTS):\n        return "dossier"',      '    if False:\n        return "dossier"',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_listed_is_named'),
    ('M88', COMPOSER, '    if name.startswith(("http://", "https://")):\n        return URL',      '    if False:\n        return URL',
          'test_nb_coder_blank_spec_data_reads.py::test_an_address_is_out_of_the_repository_and_never_refuses'),
    ('M89', COMPOSER, '    if name.startswith(("/", "~")) or re.match(r"^[A-Za-z]:/", name):\n        return ABS',      '    if name.startswith(("/", "~")):\n        return ABS',
          'test_nb_coder_blank_spec_data_reads.py::test_an_absolute_path_is_known_by_its_name'),
    ('M90', COMPOSER, '    if name.startswith(("/", "~")) or re.match(r"^[A-Za-z]:/", name):\n        return ABS',      '    if False:\n        return ABS',
          'test_nb_coder_blank_spec_data_reads.py::test_an_absolute_path_is_known_by_its_name'),
    ('M91', COMPOSER, '        return ABS\n    if name.startswith(("./", "../")):\n        return FILE',      '        return ABS\n    if False:\n        return FILE',
          'test_nb_coder_blank_spec_data_reads.py::test_a_dotted_path_is_read_from_the_notebook_folder'),
    ('M92', COMPOSER, '        return f"relatif à `{base[4:]}` (construit à l\'exécution)"',      '        return base[4:]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_hanging_on_pieces_only_the_run_knows_says_what_it_hangs_on'),
    ('M93', COMPOSER, '        return fn.attr, [fn.value]',      '        return fn.attr, []',
          'test_nb_coder_blank_spec_data_reads.py::test_a_reader_is_known_by_its_name'),
    ('M94', COMPOSER, '    return getattr(fn, "id", ""), []',      '    return "", []',
          'test_nb_coder_blank_spec_data_reads.py::test_a_data_read_is_named_with_its_cell_and_its_resolution'),
    ('M95', COMPOSER, '        modes = [getattr(k.value, "value", None) for k in call.keywords if k.arg == "mode"]',      '        modes = []',
          'test_nb_coder_blank_spec_data_reads.py::test_open_in_write_mode_given_by_keyword_is_a_write'),
    ('M96', COMPOSER, '        method = bool(on) and _path(on[0], env) is not None',      '        method = False',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_opens_itself_and_its_first_argument_is_its_mode'),
    ('M97', COMPOSER, 'for a in (args if method else args[1:])]',      'for a in (args if method else [])]',
          'test_nb_coder_blank_spec_data_reads.py::test_open_in_write_mode_is_a_write'),
    ('M98', COMPOSER, 'for a in (args if method else args[1:])]',      'for a in (args[1:] if method else args[1:])]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_opens_itself_and_its_first_argument_is_its_mode'),
    ('M99', COMPOSER, '        writing = any(isinstance(m, str) and WRITE_MODE.search(m) for m in modes)',      '        writing = False',
          'test_nb_coder_blank_spec_data_reads.py::test_open_in_write_mode_is_a_write'),
    ('M100', COMPOSER, '        return ("write" if writing else "read"), (on if method else args[:1])',      '        return "read", (on if method else args[:1])',
          'test_nb_coder_blank_spec_data_reads.py::test_open_in_write_mode_is_a_write'),
    ('M101', COMPOSER, '        return ("write" if writing else "read"), (on if method else args[:1])',      '        return ("write" if writing else "read"), args[:1]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_opens_itself_and_its_first_argument_is_its_mode'),
    ('M102', COMPOSER, '    if name in READ_METHOD:\n        return "read", on',      '    if False:\n        return "read", on',
          'test_nb_coder_blank_spec_data_reads.py::test_a_reader_is_known_by_its_name'),
    ('M103', COMPOSER, '    if name in WRITE_METHOD:\n        if name in ("mkdir", "makedirs"):',      '    if False:\n        if name in ("mkdir", "makedirs"):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_written_by_a_method_is_not_a_read'),
    ('M104', COMPOSER, '        if name in ("mkdir", "makedirs"):\n            return "write", on + args[:1]',      '        if False:\n            return "write", on + args[:1]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_the_notebook_creates_is_not_a_read'),
    ('M105', COMPOSER, '        return "write", args[:1] if name.startswith("to_") else on',      '        return "write", on',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_written_by_a_method_is_not_a_read'),
    ('M106', COMPOSER, '        return "write", args[:1] if name.startswith("to_") else on',      '        return "write", args[:1]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_written_by_a_method_is_not_a_read'),
    ('M107', COMPOSER, '    if name in LIST_NAME:\n        return "list", on + args[:1]',      '    if False:\n        return "list", on + args[:1]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_listed_is_named'),
    ('M108', COMPOSER, '    if name in LIST_NAME:\n        return "list", on + args[:1]',      '    if name in LIST_NAME:\n        return "list", on',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_listed_is_named'),
    ('M109', COMPOSER, '    if name.startswith("save") or (name == "urlretrieve" and len(args) > 1):',      '    if name.startswith("save"):',
          'test_nb_coder_blank_spec_data_reads.py::test_the_file_a_download_writes_is_written_by_the_notebook'),
    ('M110', COMPOSER, '    if name.startswith("save") or (name == "urlretrieve" and len(args) > 1):',      '    if name == "urlretrieve" and len(args) > 1:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_a_writer_saves_is_not_a_read'),
    ('M111', COMPOSER, '        return "write", args[1:] if name == "urlretrieve" else args',      '        return "write", args',
          'test_nb_coder_blank_spec_data_reads.py::test_the_address_a_download_reads_from_is_still_a_read'),
    ('M112', COMPOSER, '    if (name.startswith(("read_", "load")) and name != "loads") or name in ("genfromtxt", "open_workbook"):\n        return "read", args[:1]',      '    if False:\n        return "read", args[:1]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_reader_is_known_by_its_name'),
    ('M113', COMPOSER, '    if (name.startswith(("read_", "load")) and name != "loads") or name in ("genfromtxt", "open_workbook"):',      '    if (name.startswith(("read_", "load"))) or name in ("genfromtxt", "open_workbook"):',
          'test_nb_coder_blank_spec_data_reads.py::test_json_loads_reads_a_text_never_a_file'),
    ('M114', COMPOSER, '    if (name.startswith(("read_", "load")) and name != "loads") or name in ("genfromtxt", "open_workbook"):',      '    if (name.startswith(("read_", "load")) and name != "loads"):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_reader_is_known_by_its_name'),
    ('M115', COMPOSER, '    if (name.startswith(("read_", "load")) and name != "loads") or name in ("genfromtxt", "open_workbook"):',      '    if (name.startswith(("read_",)) and name != "loads") or name in ("genfromtxt", "open_workbook"):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_reader_is_known_by_its_name'),
    ('M116', COMPOSER, '        return "read", args[:1]\n    return "", []',      '        return "read", []\n    return "", []',
          'test_nb_coder_blank_spec_data_reads.py::test_a_data_read_is_named_with_its_cell_and_its_resolution'),
    ('M117', COMPOSER, '            if name is not None:\n                return None',      '            if False:\n                return None',
          'test_nb_coder_blank_spec_data_reads.py::test_a_chain_with_an_unknown_piece_names_nothing'),
    ('M118', COMPOSER, '            unknown.append(ast.unparse(part))',      '            pass',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_hanging_on_pieces_only_the_run_knows_says_what_it_hangs_on'),
    ('M119', COMPOSER, '            name, base = got[0], ("var:" + sep.join(unknown) if unknown else got[1])',      '            name, base = got[0], got[1]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_hanging_on_pieces_only_the_run_knows_says_what_it_hangs_on'),
    ('M120', COMPOSER, '        elif name:',      '        elif False:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_data_read_is_named_with_its_cell_and_its_resolution'),
    ('M121', COMPOSER, '            name += sep + got[0]',      '            name += "/" + got[0]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_joined_by_a_plus_is_read'),
    ('M122', COMPOSER, '    if name.startswith(("./", "../")):\n        base = FILE',      '    if False:\n        base = FILE',
          'test_nb_coder_blank_spec_data_reads.py::test_a_dotted_name_built_by_a_chain_starts_from_the_notebook_folder'),
    ('M123', COMPOSER, '    if name is None:\n        return None\n    if name.startswith(("./", "../")):',      '    if False:\n        return None\n    if name.startswith(("./", "../")):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_every_piece_of_which_only_the_run_knows_names_nothing'),
    ('M124', COMPOSER, '        else:\n            name = got[0]',      '        elif False:\n            name = got[0]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_an_empty_path_is_relative_to_the_working_directory'),
    ('M125', COMPOSER, '    return (got[0].rsplit("/", 1)[0], got[1]) if got else None',      '    return got',
          'test_nb_coder_blank_spec_data_reads.py::test_a_parent_step_is_read'),
    ('M126', COMPOSER, '        name = node.value.replace("\\\\", "/")',      '        name = node.value',
          'test_nb_coder_blank_spec_data_reads.py::test_a_windows_separator_is_read_as_a_separator'),
    ('M127', COMPOSER, '    if isinstance(node, ast.Constant) and isinstance(node.value, str):',      '    if isinstance(node, ast.Constant):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_number_is_not_a_path'),
    ('M128', COMPOSER, '        if node.id == "__file__":\n            return "", FILE',      '        if False:\n            return "", FILE',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_relative_to_the_notebook_folder_says_so'),
    ('M129', COMPOSER, '        if node.id == "__file__":\n            return "", FILE',      '        if node.id == "__file__":\n            return "", CWD',
          'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_argument_carries_the_notebook_folder_says_so'),
    ('M130', COMPOSER, '        if node.id in env and node.id not in seen:',      '        if node.id in env:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_variable_built_on_itself_names_nothing'),
    ('M131', COMPOSER, '            return _path(env[node.id], env, seen | {node.id})',      '            return None',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_its_own_is_read_too'),
    ('M132', COMPOSER, '        return _up(node.value, env, seen) if node.attr in ("parent", "parents") else None',      '        return None',
          'test_nb_coder_blank_spec_data_reads.py::test_a_parent_step_is_read'),
    ('M133', COMPOSER, '        return _path(node.value, env, seen)',      '        return None',
          'test_nb_coder_blank_spec_data_reads.py::test_a_parent_taken_by_index_is_the_notebook_folder'),
    ('M134', COMPOSER, '        if name == "Path":\n',      '        if False:\n',
          'test_nb_coder_blank_spec_data_reads.py::test_a_data_read_is_named_with_its_cell_and_its_resolution'),
    ('M135', COMPOSER, 'if node.args else ("", CWD)',      'if node.args else ("", FILE)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_the_working_directory_says_so'),
    ('M136', COMPOSER, '        if name in SAME_PATH or name in UP:',      '        if False:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_relative_to_the_notebook_folder_says_so'),
    ('M137', COMPOSER, '                if (got := _path(part, env, seen)):',      '                if False:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_taken_by_dirname_is_the_folder'),
    ('M138', COMPOSER, '                    return _up(part, env, seen) if name in UP else got',      '                    return got',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_taken_by_dirname_is_the_folder'),
    ('M139', COMPOSER, '        if name in OUTSIDE:\n            return "", OUT',      '        if False:\n            return "", OUT',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_of_a_folder_the_run_builds_outside_the_repository_is_never_refused'),
    ('M140', COMPOSER, '        if name in ("cwd", "getcwd"):\n            return "", CWD',      '        if False:\n            return "", CWD',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_the_working_directory_says_so'),
    ('M141', COMPOSER, '        if name in ("cwd", "getcwd"):\n            return "", CWD',      '        if name in ("cwd", "getcwd"):\n            return "", ABS',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_the_working_directory_says_so'),
    ('M142', COMPOSER, '        if name == "home":\n            return "", ABS',      '        if False:\n            return "", ABS',
          'test_nb_coder_blank_spec_data_reads.py::test_an_absolute_path_is_known_by_its_name'),
    ('M143', COMPOSER, '        if name == "join":\n',      '        if False:\n',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_joined_by_the_os_module_is_read'),
    ('M144', COMPOSER, '        if name == "joinpath":\n            return _chain(on + list(node.args), env, seen, "/")',      '        if False:\n            return _chain(on + list(node.args), env, seen, "/")',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_joined_by_joinpath_is_read'),
    ('M145', COMPOSER, '        if name == "joinpath":\n            return _chain(on + list(node.args), env, seen, "/")',      '        if name == "joinpath":\n            return _chain(list(node.args), env, seen, "/")',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_joined_by_joinpath_is_read'),
    ('M146', COMPOSER, '    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Div, ast.Add)):',      '    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Div,)):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_joined_by_a_plus_is_read'),
    ('M147', COMPOSER, '"/" if isinstance(node.op, ast.Div) else "")',      '"/" if isinstance(node.op, ast.Div) else "/")',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_joined_by_a_plus_is_read'),
    ('M148', COMPOSER, '"/" if isinstance(node.op, ast.Div) else "")',      '"/" if False else "")',
          'test_nb_coder_blank_spec_data_reads.py::test_a_data_read_is_named_with_its_cell_and_its_resolution'),
    ('M149', COMPOSER, '    if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):',      '    if False and isinstance(node.targets[0], ast.Name):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_its_own_is_read_too'),
    ('M150', COMPOSER, '    if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):',      '    if isinstance(node, ast.Assign) and isinstance(node.targets[0], (ast.Name, ast.Tuple)):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_unpacked_from_a_tuple_is_not_the_whole_tuple'),
    ('M151', COMPOSER, '    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:',      '    if False and isinstance(node.target, ast.Name) and node.value is not None:',
          'test_nb_coder_blank_spec_data_reads.py::test_an_annotated_path_variable_is_followed'),
    ('M152', COMPOSER, '    for text in _parse_candidates(src):\n        try:\n            return _parse(text)',      '    for text in _parse_candidates(src)[:1]:\n        try:\n            return _parse(text)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_cell_read_in_a_wrapped_form_is_read'),
    ('M153', COMPOSER, '        except (SyntaxError, ValueError):\n            continue\n    return None',      '        except SyntaxError:\n            continue\n    return None',
          'test_nb_coder_blank_spec_data_reads.py::test_a_cell_no_form_can_compile_names_nothing'),
    ('M154', COMPOSER, '                env[var] = node.value',      '                pass',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_its_own_is_read_too'),
    ('M155', COMPOSER, '            use, nodes = _use(call, env)',      '            use, nodes = _use(call)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_opens_itself_and_its_first_argument_is_its_mode'),
    ('M156', COMPOSER, '                if (got := _path(node, env)):',      '                if False and (got := _path(node, env)):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_data_read_is_named_with_its_cell_and_its_resolution'),
    ('M157', COMPOSER, '{"read": "lecture", "list": "construction"}.get(use, use)',      '{"read": "lecture", "list": "lecture"}.get(use, use)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_listed_is_named'),
    ('M158', COMPOSER, '            if isinstance(value, ast.Call) and _use(value)[0]:',      '            if False and isinstance(value, ast.Call) and _use(value)[0]:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_chain_with_an_unknown_piece_names_nothing'),
    ('M159', COMPOSER, '            if not isinstance(value, (ast.Constant, ast.Name)) and (got := _path(value, env)):',      '            if not isinstance(value, ast.Name) and (got := _path(value, env)):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_bare_literal_assigned_to_a_variable_is_not_a_path_until_a_call_takes_it'),
    ('M160', COMPOSER, '            if not isinstance(value, (ast.Constant, ast.Name)) and (got := _path(value, env)):',      '            if not isinstance(value, ast.Constant) and (got := _path(value, env)):',
          'test_nb_coder_blank_spec_data_reads.py::test_an_alias_of_a_path_variable_is_not_a_second_path'),
    ('M161', COMPOSER, '            if not isinstance(value, (ast.Constant, ast.Name)) and (got := _path(value, env)):',      '            if False and (got := _path(value, env)):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_the_source_only_builds_is_named_even_when_nothing_uses_it'),
    ('M162', COMPOSER, '                events.append((i, got[0], got[1], "construction"))',      '                events.append((i, got[0], got[1], "lecture"))',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_only_built_is_named_and_never_refuses'),
    ('M163', COMPOSER, '    written = {name for _i, name, _base, how in events if how == "write"}',      '    written = {name for _i, name, _base, how in events if False}',
          'test_nb_coder_blank_spec_data_reads.py::test_a_write_is_not_a_read'),
    ('M164', COMPOSER, '        if kind is not None and name not in written:',      '        if name not in written:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_that_is_not_data_is_not_named'),
    ('M165', COMPOSER, '        if kind is not None and name not in written:',      '        if kind is not None:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_write_is_not_a_read'),
    ('M166', COMPOSER, 'met.setdefault((i, name), {',      'met.__setitem__((i, name), {',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_read_in_the_cell_that_builds_it_is_a_read'),
    ('M167', COMPOSER, '"resolution": _say(base), "kind": kind,',      '"resolution": base, "kind": kind,',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_hanging_on_a_variable_is_named_and_never_refused'),
    ('M168', COMPOSER, '    read = {r["name"] for r in met.values() if r["via"] == "lecture"}',      '    read = set()',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_its_own_is_read_too'),
    ('M169', COMPOSER, 'r["name"] in read or any(n.startswith(r["name"] + "/") for n in names))),',      'any(n.startswith(r["name"] + "/") for n in names))),',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_built_on_its_own_is_read_too'),
    ('M170', COMPOSER, 'r["name"] in read or any(n.startswith(r["name"] + "/") for n in names))),',      'r["name"] in read or any(False for n in names))),',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_is_hidden_by_the_longer_name_built_or_read_under_it'),
    ('M171', COMPOSER, 'if r["via"] == "lecture" or not (',      'if not (',
          'test_nb_coder_blank_spec_data_reads.py::test_a_data_read_is_named_with_its_cell_and_its_resolution'),
    ('M172', COMPOSER, '    return list(getter()) if getter is not None else []',      '    return []',
          'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_file_is_on_the_ref_names_the_folder_that_holds_it'),
    ('M173', COMPOSER, '    return list(getter()) if getter is not None else []',      '    return list(getter())',
          'test_nb_coder_blank_spec_data_reads.py::test_a_tree_that_cannot_read_the_ref_names_no_folder_and_no_twin'),
    ('M174', COMPOSER, '    for suffix in ("-Python.ipynb", "-CSharp.ipynb", "-Rust.ipynb"):',      '    for suffix in ("-Python.ipynb", "-Rust.ipynb"):',
          'test_nb_coder_blank_spec_data_reads.py::test_the_twin_of_the_same_grain_is_looked_at_first_among_the_neighbours'),
    ('M175', COMPOSER, '    twins = [n for n in base_names if n.endswith(".ipynb") and n != src and _stem(n) == stem]',      '    twins = [n for n in base_names if n.endswith(".ipynb") and _stem(n) == stem]',
          'test_nb_coder_blank_spec_data_reads.py::test_the_source_is_never_the_jumeau_that_resolves'),
    ('M176', COMPOSER, '    others = [n for n in base_names if n.endswith(".ipynb") and n != src and n not in twins]',      '    others = [n for n in base_names if n.endswith(".ipynb") and n not in twins]',
          'test_nb_coder_blank_spec_data_reads.py::test_the_source_is_never_the_jumeau_that_resolves'),
    ('M177', COMPOSER, '    for cand in (twins + others)[:4]:',      '    for cand in (twins + others)[:0]:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M178', COMPOSER, '    for cand in (twins + others)[:4]:',      '    for cand in (others + twins)[:4]:',
          'test_nb_coder_blank_spec_data_reads.py::test_the_twin_of_the_same_grain_is_looked_at_first_among_the_neighbours'),
    ('M179', COMPOSER, '        if tree is None or not tree.exists(f"{folder}/{cand}"):',      '        if False or not tree.exists(f"{folder}/{cand}"):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_tree_that_cannot_read_the_ref_names_no_folder_and_no_twin'),
    ('M180', COMPOSER, '        if tree is None or not tree.exists(f"{folder}/{cand}"):',      '        if tree is None or tree.exists(f"{folder}/{cand}"):',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M181', COMPOSER, '        except SpecError:\n            continue\n        if basename in text:',      '        except KeyError:\n            continue\n        if basename in text:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_neighbour_the_tree_cannot_read_is_passed_over'),
    ('M182', COMPOSER, '        if basename in text:\n            return cand',      '        if False:\n            return cand',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_that_is_on_the_ref_names_the_folder_that_holds_it'),
    ('M183', COMPOSER, '        return -same, path',      '        return same, path',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_found_in_many_folders_shows_the_nearest_three_and_counts_the_others'),
    ('M184', COMPOSER, '        if r["kind"] == "dossier":',      '        if False:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_that_is_on_the_ref_names_the_folder_that_holds_it'),
    ('M185', COMPOSER, 'hits = [d for d in dirs if d == plain or d.endswith("/" + plain)]',      'hits = [d for d in dirs if d.endswith("/" + plain)]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_at_the_root_of_the_ref_is_on_the_ref'),
    ('M186', COMPOSER, 'hits = [d for d in dirs if d == plain or d.endswith("/" + plain)]',      'hits = [d for d in dirs if d == plain or d.endswith(plain)]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_that_only_ends_with_the_name_is_not_that_folder'),
    ('M187', COMPOSER, 'hits = [p for p in paths if p == name or p.endswith("/" + plain.lstrip("/"))]',      'hits = [p for p in paths if p.endswith("/" + plain.lstrip("/"))]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_at_the_root_of_the_ref_is_on_the_ref'),
    ('M188', COMPOSER, 'hits = [p for p in paths if p == name or p.endswith("/" + plain.lstrip("/"))]',      'hits = [p for p in paths if p == name or p.endswith(plain.lstrip("/"))]',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_that_only_ends_with_the_name_is_not_that_file'),
    ('M189', COMPOSER, '        if exact in hits:',      '        if False:',
          'test_nb_coder_blank_spec_data_reads.py::test_the_file_at_the_place_the_name_says_is_shown_first'),
    ('M190', COMPOSER, '            hits = [exact] + [h for h in hits if h != exact]',      '            hits = [h for h in hits if h != exact]',
          'test_nb_coder_blank_spec_data_reads.py::test_the_file_at_the_place_the_name_says_is_shown_first'),
    ('M191', COMPOSER, '        at = posixpath.normpath(posixpath.join(folder, plain)) if r["resolution"] in (CWD, FILE) else plain',      '        at = plain',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_under_a_submodule_of_the_ref_is_on_the_ref'),
    ('M192', COMPOSER, '        depth = len(steps) + (r["kind"] == "dossier")',      '        depth = len(steps)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_that_is_a_submodule_of_the_ref_is_on_the_ref'),
    ('M193', COMPOSER, '        hits += [at] if through else []',      '        hits += []',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_under_a_submodule_of_the_ref_is_on_the_ref'),
    ('M194', COMPOSER, '"/".join(steps[:k]) in known), None)',      '"/".join(steps[:k]) not in known), None)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_under_a_submodule_of_the_ref_is_on_the_ref'),
    ('M195', COMPOSER, 'plain = re.sub(r"^(\\.{1,2}/)+", "", name)',      'plain = re.sub(r"^(\\.{1}/)+", "", name)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_dotted_name_is_found_on_the_ref_by_where_it_ends'),
    ('M196', COMPOSER, 'plain = re.sub(r"^(\\.{1,2}/)+", "", name)',      'plain = re.sub(r"^(\\.{1,2}/)", "", name)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_dotted_name_is_found_on_the_ref_by_where_it_ends'),
    ('M197', COMPOSER, '        relative = r["resolution"] not in (ABS, URL, OUT)',      '        relative = r["resolution"] not in (ABS, URL)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_of_a_folder_the_run_builds_outside_the_repository_is_never_refused'),
    ('M198', COMPOSER, '        written = r["resolution"] in (CWD, FILE)',      '        written = relative',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_hanging_on_a_variable_is_named_and_never_refused'),
    ('M199', COMPOSER, '        written = r["resolution"] in (CWD, FILE)',      '        written = True',
          'test_nb_coder_blank_spec_data_reads.py::test_an_absolute_read_is_named_absolute_and_is_not_refused'),
    ('M200', COMPOSER, '        written = r["resolution"] in (CWD, FILE)',      '        written = False',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_passed_to_a_reader_by_its_variable_may_refuse'),
    ('M201', COMPOSER, '        if not hits and written and r["kind"] == "data" and r["via"] == "lecture":',      '        if False and not hits and written and r["kind"] == "data" and r["via"] == "lecture":',
          'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_file_is_not_on_the_ref_is_refused_at_the_door'),
    ('M202', COMPOSER, '        if not hits and written and r["kind"] == "data" and r["via"] == "lecture":',      '        if not hits and written and r["via"] == "lecture":',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_read_as_one_path_is_never_refused'),
    ('M203', COMPOSER, '        if not hits and written and r["kind"] == "data" and r["via"] == "lecture":',      '        if not hits and written and r["kind"] == "data":',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_only_built_is_named_and_never_refuses'),
    ('M204', COMPOSER, '        if not hits and written and r["kind"] == "data" and r["via"] == "lecture":',      '        if written and r["kind"] == "data" and r["via"] == "lecture":',
          'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_file_is_on_the_ref_names_the_folder_that_holds_it'),
    ('M205', COMPOSER, 'target = folder.rstrip("/") + "/"',      'target = folder.rstrip("/")',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_whose_name_only_starts_like_the_target_folder_is_not_the_target_folder'),
    ('M206', COMPOSER, '        hits.sort(key=_near(target))',      '        hits.sort(key=lambda h: h)',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_found_in_many_folders_shows_the_nearest_three_and_counts_the_others'),
    ('M207', COMPOSER, '        under = [h for h in hits if h.startswith(target)]',      '        under = hits',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M208', COMPOSER, '                         "outside": relative and not under, "target_folder": folder,',      '                         "outside": False, "target_folder": folder,',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M209', COMPOSER, '                         "outside": relative and not under, "target_folder": folder,',      '                         "outside": not under, "target_folder": folder,',
          'test_nb_coder_blank_spec_data_reads.py::test_an_absolute_read_is_named_absolute_and_is_not_refused'),
    ('M210', COMPOSER, '                         if relative and not under else None})',      '                         if False else None})',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M211', COMPOSER, '    built = ", chemin construit"',      '    built = ""',
          'test_nb_coder_blank_spec_data_reads.py::test_a_path_only_built_is_named_and_never_refuses'),
    ('M212', COMPOSER, '                      f"{built if r[\'via\'] == \'construction\' else \'\'})" for r in resolved)',      '                      f"{built})" for r in resolved)',
          'test_nb_coder_blank_spec_data_reads.py::test_the_bullet_names_the_cell_the_name_and_the_resolution'),
    ('M213', COMPOSER, '        if r["resolution"] == ABS:\n',      '        if False:\n',
          'test_nb_coder_blank_spec_data_reads.py::test_an_absolute_read_is_named_absolute_and_is_not_refused'),
    ('M214', COMPOSER, '        if r["resolution"] == URL:\n',      '        if False:\n',
          'test_nb_coder_blank_spec_data_reads.py::test_an_address_is_out_of_the_repository_and_never_refuses'),
    ('M215', COMPOSER, '        if r["resolution"] == OUT:\n',      '        if False:\n',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_of_a_folder_the_run_builds_outside_the_repository_is_never_refused'),
    ('M216', COMPOSER, '        if r["hits"]:\n',      '        if False:\n',
          'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_file_is_on_the_ref_names_the_folder_that_holds_it'),
    ('M217', COMPOSER, '            where = ", ".join(f"`{f}/`" for f in r["folders"][:3])',      '            where = ""',
          'test_nb_coder_blank_spec_data_reads.py::test_a_read_whose_file_is_on_the_ref_names_the_folder_that_holds_it'),
    ('M218', COMPOSER, '            where = ", ".join(f"`{f}/`" for f in r["folders"][:3])',      '            where = ", ".join(f"`{f}/`" for f in r["folders"][:2])',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_found_in_many_folders_shows_the_nearest_three_and_counts_the_others'),
    ('M219', COMPOSER, '            if len(r["folders"]) > 3:',      '            if len(r["folders"]) > 8:',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_found_in_many_folders_shows_the_nearest_three_and_counts_the_others'),
    ('M220', COMPOSER, '                where += f" et {len(r[\'folders\']) - 3} autres dossiers du ref"',      '                where += f" et {len(r[\'folders\']) - 2} autres dossiers du ref"',
          'test_nb_coder_blank_spec_data_reads.py::test_a_name_found_in_many_folders_shows_the_nearest_three_and_counts_the_others'),
    ('M221', COMPOSER, '            if r["through"]:\n',      '            if False:\n',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_under_a_submodule_of_the_ref_is_on_the_ref'),
    ('M222', COMPOSER, '                     if not r["outside"] else',      '                     if r["outside"] else',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_inside_the_target_folder_says_nothing_about_the_twins'),
    ('M223', COMPOSER, 'HORS du dossier de la cible ',      'dans le dossier de la cible ',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M224', COMPOSER, '            place = "hors du ref : aucun chemin du ref ne porte ce nom"',      '            place = "sur le ref"',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_that_is_not_on_the_ref_is_named_and_never_refused'),
    ('M225', COMPOSER, '        if r["outside"]:\n',      '        if False:\n',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M226', COMPOSER, 'le résout (il le lit déjà)" if r["resolver"]',      'le résout (il le lit déjà)" if False',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it'),
    ('M227', COMPOSER, '                   else " ; aucun jumeau du dossier de la cible ne le lit — le chemin est écrit dans la page")',      '                   else "")',
          'test_nb_coder_blank_spec_data_reads.py::test_a_file_no_twin_reads_says_that_the_page_writes_the_path'),
    ('M228', COMPOSER, '    many = ("un fichier ou un dossier de données" if len(resolved) == 1',      '    many = ("un fichier ou un dossier de données" if len(resolved) == 2',
          'test_nb_coder_blank_spec_data_reads.py::test_a_folder_of_data_that_is_on_the_ref_names_the_folder_that_holds_it'),
    ('M229', COMPOSER, '    if reads:\n        data_bullet = data_reads_bullet(',      '    if True:\n        data_bullet = data_reads_bullet(',
          'test_nb_coder_blank_spec_data_reads.py::test_a_source_without_data_reads_keeps_a_byte_identical_body'),
    ('M230', COMPOSER, '        except (SyntaxError, ValueError):\n            continue\n    return None',      '        except ValueError:\n            continue\n    return None',
          'test_nb_coder_blank_spec_data_reads.py::test_a_cell_no_form_reads_names_nothing'),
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
