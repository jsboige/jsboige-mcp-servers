# Crashpad dump evidence — which tool answers which question

**Issue:** roo-extensions#5481 (grey-screen incidents compared across seats).
**Scope of this page:** the local, read-only evidence tools and what each one can
and cannot say. They collect nothing remotely and upload nothing.

## Which question → which tool

| Question | Tool | What it answers |
|---|---|---|
| What crashes are recorded **on this seat**, by class, with which versions? | `node scripts/crashpad-dumps.mjs --json` | One inventory of the Crashpad reports directory: dumps by class (`renderer-v8-oom`, `renderer`, `utility`, …), VS Code / Electron versions and OOM extension folders, first/last instants, and what could not be read. **The raw inventory is not exportable** (see below). |
| Is the affected seat different from a seat that is not affected? | `node scripts/crashpad-compare.mjs --a affected.json --b control.json [--json] [--out report.md]` | Two **saved** inventories side by side: versions (shared / only A / only B), dumps by class with the delta, the time range each report covers and their overlap, and what could not be read on each side. **This report is the exportable one.** |
| Memory pressure, GPU, Windows events around an incident? | The **Maintenance probes** (Maintenance workspace) | Not in these tools. The comparison report names this limit on every side instead of guessing. |

## Producing the two inputs

```powershell
# On the affected seat (save the JSON; PowerShell 5.1 `>` writes UTF-16 LE, which is read back)
node scripts/crashpad-dumps.mjs --json > affected.json
# On the control seat
node scripts/crashpad-dumps.mjs --json > control.json
# Anywhere both files are available
node scripts/crashpad-compare.mjs --a affected.json --b control.json --label-a po-affected --label-b po-control --out comparison.md
```

`--out` never overwrites an existing file and never targets one of the inputs.
Exit codes of the comparison: `0` = comparison produced (a side may still be
"not measured"), `1` = an input file cannot be read **or an internal failure**
(nothing was compared), `2` = usage error, a file that is not an inventory, or
`--out` that could not be written.

## The raw inventory is NOT exportable

`crashpad-dumps.mjs --json` writes what it read: the annotations of each dump,
including the `v8-oom-stack` annotation, which can carry a file path, an
extension folder, or text shaped like a conversation. **That file must not
travel** — not in an issue, not in a chat, not in a pull request.

What travels is the **comparison**: `crashpad-compare.mjs` reads two saved
inventories and writes a report made of derived facts. A value taken from a dump
is printed **only when it has a known shape** — a class of the vocabulary below,
a version (digits, with a pre-release word of a closed list), an extension folder
(`publisher.name-version`, with an optional platform); anything else is
**counted, never printed**. Bounding or redacting a raw value would not be
enough: a secret fits in 200 characters.

**Residual limit**: `publisher.name` is copied from the dump, because which
extension was in the stack is the question asked. A dump fabricated on purpose
could put a word of its own there. Read that line before the report leaves the
seat.

The known classes: `renderer`, `renderer-v8-oom`, `utility`, `utility-network`,
`browser`, `gpu-process`, `extension-host`, `node`, `ptyhost`, `zygote`,
`sandboxed-renderer`, `cli`, `crashpad-handler`, `watchdog-process`,
`v8-worker`, `unknown-process`, `unmeasured` — plus the bucket `other`, which
counts a class outside this list without printing it.

## The three rules that govern the comparison

1. **A value missing on one side is `not measured`, never "no difference".** An
   unreadable directory, a missing dumps list, a capped list (`--max-files`), a
   `--since` window and unreadable dumps are each named on the side that carries
   them; the comparison is then "not comparable" rather than a ranking. A
   **measured zero** stays a zero: an empty directory that was read is not
   "not measured", and no report proves anything about crashes that left no dump.
2. **A difference is only a difference when both sides were counted exactly.** A
   dump that could not be read would have carried a class of its own, so the
   class counts of that side are lower bounds and the difference between them is
   `not measured`, with the reason named. A class nobody carries on a measured
   side is `0`, not `not measured`.
3. **The report is exportable** (criterion 4): it carries derived facts and the
   values that have a known shape (above). No other annotation value, no dump file
   name, no reports directory and no conversation text reaches it; a side that
   could not be read is named by its error code only, personal paths (any user's
   home) are replaced with `<home>`, and every derived value is bounded to a
   single line. Time is compared as instants in UTC, never as local clock text.
   **Nothing on stderr ever echoes a path**: an error names the side and the
   reason.

Same versions on both sides do not clear a seat; different versions do not prove
an update caused a crash. Causality stays a hypothesis until demonstrated.

## Local cost

`crashpad-dumps.mjs` reads at most 256 KB per dump and 200 dumps per directory
(defaults; see `--max-files`), never loads memory regions or stacks, and never
modifies a dump. `crashpad-compare.mjs` reads two saved JSON files and writes at
most one report. Its redaction is **linear**: a run of separators is consumed
once, so a path made of 100 000 separators costs the same order of time as a
short one.
