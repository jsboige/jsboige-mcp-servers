# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_audit/nb_audit_hourly.ps1
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
# Hourly pre-audit pass (CoursIA #17073, mode (b)): produce fresh records, then deliver them.
# KNOWN RESIDUAL (named, ms#2112 11/12 arbitration): the pass stays GREEN while at least one
# fresh record is ahead, even with to-do notebooks resting -- `at_rest` / `fresh_ahead` in
# last-result.json show it; `consecutive_failures` alone does not.
# Run by the user-level scheduled task that register_hourly.ps1 creates. Record: _iteration_log/nb_audit_pilot/NOTES.md
# Series: 17107/17239/17357 = the original pilot (all at 0 remaining, kept: they cost 3 REST reads and
# pick up anything new). 17692 (02-ML-Cours) + 19451 = wave 1 of the converged Hermes+NanoClaw order
# (08/10 evening, user green light same day): one wave at a time, prod first, pass size at our call,
# joint re-evaluation after each wave. #19451 is a wide series (14 sections, 226 unchecked) --
# --subpath scopes it; the prefix switched Audio/ -> Image/ on 10/10 11:20Z when Audio/ hit 38/38
# checked with zero remaining (trigger recorded in the surveillance spec, PR #113). Audio/ notebooks
# stay covered: already-audited ones need nothing, PR-open ones are skipped by the runner itself.
# Image/ -> Video/ switch on 12/11 13:50Z: the runner reported 0 picked in Image/ (3 unchecked but
# already audited in comments) while NanoClaw had started auditing Video/ notebooks in FULL READ
# without pre-audit dossiers (01-3, 01-4, 02-2 audited 12/11 02:12-06:13Z) -- the exact cost the
# producer exists to cut. Dry-run before the switch: 3 Video notebooks selected, nothing written.
# The skip list the order named (PR #19868) was stale within hours (closed-superseded by #19854);
# the runner now derives per pass which notebooks an open PR is about to change and skips those by itself.
# Video/ -> Texte/ switch on 16/11 11:56Z, on CoursIA's arbitration (myia-ai-01:CoursIA, 12:47Z):
# the producer was stopped for SIX Video/ dossiers from 12/11 that NanoClaw never consumed
# (`--lookahead 6` reached, ok:true, 0 selected -- a legitimate idle, not a failure). CoursIA chose
# the wave switch over waiting: keeping the prefix would freeze production behind dossiers nobody
# reads. The six go to myia-po-2027:CoursIA (Video environment, already took 02-2 LTX in #26398).
# Dry-run before the switch: 2 Texte/ notebooks selected (10d_TensorSharp, 22_Evaluating_Generated_Text),
# nothing written. Video/ stays at 21 unchecked by US -- it is po-2027's now, and the runner's own
# PR-skip plus the audited-comments count mean nothing already covered is re-produced.
# Ledger sources (runner --ledger OWNER=PATH, 30/11): the C#/Rust twins born since 22/11 enter no
# checklist, so Hermes audited them in FULL READ with no dossier. Hermes chose (29/11 23:44Z) a
# source read from its own ledger under its rule (b). The path is a seat input, not a harness
# binding: -Ledger, else NB_AUDIT_LEDGERS ('Owner=path;Owner2=path2'); empty = checklists only.
param([int[]]$Series = @(17107, 17239, 17357, 17692, 19451), [int]$PerSeries = 3,
      [string[]]$Subpath = @('19451:Texte/'), [string]$Python = '',
      [string]$Repo = 'd:/dev/CoursIA-skaudit', [string[]]$Ledger = @())
if (-not $Ledger -and $env:NB_AUDIT_LEDGERS) {
    $Ledger = @($env:NB_AUDIT_LEDGERS -split ';' | Where-Object { $_.Trim() } | ForEach-Object { $_.Trim() })
}
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $env:LOCALAPPDATA 'nbaudit\logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir ('hourly-{0:yyyyMMdd}.log' -f (Get-Date).ToUniversalTime())
$env:PYTHONIOENCODING = 'utf-8'
# Interpreter resolution (roo-extensions #4781 condition 3): -Python param, then
# NB_AUDIT_PYTHON env, then the sk-agent venv two levels up (the layout the harness has
# once it lives at mcps/internal/servers/sk-agent/harness/nb_audit/ -- that venv carries
# the `mcp` package; the ../..\sk_agent.py marker keeps an unrelated ../.. from matching),
# then whatever `python` resolves to on PATH. No hard-coded path.
$py = $Python
if (-not $py) { $py = $env:NB_AUDIT_PYTHON }
if (-not $py) {
    $venvPy = Join-Path $here '..\..\venv\Scripts\python.exe'
    if ((Test-Path $venvPy) -and (Test-Path (Join-Path $here '..\..\sk_agent.py'))) { $py = (Resolve-Path $venvPy).Path }
}
if (-not $py) { $py = 'python' }
Set-Location $here
# --- one writer, one encoding (ms#2112, 12/12) -----------------------------------------
# Measured defect: `Stamp` wrote with Add-Content (ANSI under Windows PowerShell 5.1) while
# `& $py ... *>> $log` went through Out-File -Append (UTF-16LE under 5.1) -- the SAME journal
# mixed two encodings. Both writers now go through Append-Log: UTF-8 without BOM, the repo
# rule. The child's stdout is decoded as UTF-8 to match (PYTHONIOENCODING is set above).
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
function Append-Log([string]$text) {
    [System.IO.File]::AppendAllText($log, $text, $script:Utf8NoBom)
}
function Stamp($m) {
    Append-Log ('=== {0:yyyy-MM-ddTHH:mm:ss}Z {1}{2}' -f (Get-Date).ToUniversalTime(), $m, [Environment]::NewLine)
}

# The pass publishes a durable result. It CANNOT rely on its exit code: the scheduled task
# launches wscript.exe on a launcher VBS (GENERATED by register_hourly.ps1 into
# %LOCALAPPDATA%\nbaudit\bin -- never committed with absolute paths, roo-extensions #4781
# condition 4), whose `Run(..., 0, False)` does not wait
# and hands back nothing, so wscript itself always exits 0. Measured 08/10/2026: a VBS with that
# exact tail running a child that exits 7 returned 0. A 37 h outage (07/10 00:05Z -> 08/10 13:05Z,
# 32 consecutive rc=1 passes) therefore left `LastTaskResult` at 0 the whole time -- the log line
# was the only trace, and nothing read the log. The state file below is the signal that survives:
# one line, machine-readable, written on every pass including the failing ones, with a failure
# counter that makes a multi-day silence impossible to miss.
$stateFile = Join-Path (Split-Path -Parent $logDir) 'last-result.json'
# The runner's own counts for this pass (planned, published, at_rest, fresh_ahead): written by
# nb_audit_runner.py --pass-state. They make a PARTIAL yield readable without the log (measured
# 06-07/12: 0/3 published for 12 h while `ok:true`), so the watcher can pick its own threshold
# instead of the harness guessing it. A missing file (older runner) leaves them at 0.
$passStateFile = Join-Path (Split-Path -Parent $logDir) 'last-pass.json'
function Write-State($runnerRc, $deliverRc) {
    # deliver_rc != 0 means a real send failed (nb_audit_deliver.py returns 1 only when some
    # message did not go out; "nothing to deliver" is 0), so both codes count as a failure.
    $ok = ($runnerRc -eq 0) -and ($deliverRc -eq 0)
    $prev = 0
    if (Test-Path $stateFile) {
        try { $prev = [int](Get-Content $stateFile -Raw | ConvertFrom-Json).consecutive_failures } catch { $prev = 0 }
    }
    $fails = 0
    if (-not $ok) { $fails = $prev + 1 }
    $planned = 0; $published = 0; $atRest = 0; $freshAhead = 0
    if (Test-Path $passStateFile) {
        try {
            $ps = Get-Content $passStateFile -Raw | ConvertFrom-Json
            $planned = [int]$ps.planned; $published = [int]$ps.published
            $atRest = [int]$ps.at_rest; $freshAhead = [int]$ps.fresh_ahead
        } catch { }
    }
    $state = [ordered]@{
        ts                   = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        runner_rc            = $runnerRc
        deliver_rc           = $deliverRc
        ok                   = $ok
        consecutive_failures = $fails
        planned              = $planned
        published            = $published
        at_rest              = $atRest
        fresh_ahead          = $freshAhead
        series               = @($Series)
        per_series           = $PerSeries
        subpath              = @($Subpath)
        ledger               = @($Ledger)
    }
    # UTF-8 no BOM: Add-Content/Out-File would prepend one and break the parser (global rule).
    [System.IO.File]::WriteAllText($stateFile, ($state | ConvertTo-Json -Compress), [System.Text.UTF8Encoding]::new($false))
}

$rcRunner = -1
$rcDeliver = -1
try {
    Stamp 'runner'
    $runnerArgs = @('nb_audit_runner.py', '--series') + $Series + @('--per-series', $PerSeries)
    # The CoursIA checkout is an INPUT of the run, not a harness binding (F2, vllm#438): the
    # harness has no default for it, so this launcher passes the seat's path explicitly.
    if (-not $Repo) { $Repo = $env:NB_AUDIT_REPO }
    if (-not $Repo) { Stamp 'FAILED: no --Repo and no NB_AUDIT_REPO'; exit 2 }
    $runnerArgs += @('--repo', $Repo)
    foreach ($sp in $Subpath) { $runnerArgs += @('--subpath', $sp) }
    foreach ($lg in $Ledger) { $runnerArgs += @('--ledger', $lg) }
    # stale counts must never survive a runner that dies before writing its own: dropped here,
    # rewritten by the runner at each of its exits (dry-run writes nothing). The path travels by
    # ENV, not by flag: an OLD runner in a mixed tree must still run (it would refuse an unknown
    # argument and publish nothing).
    Remove-Item $passStateFile -Force -ErrorAction SilentlyContinue
    $env:NB_AUDIT_PASS_STATE = $passStateFile
    & $py @runnerArgs 2>&1 | ForEach-Object { Append-Log ("{0}{1}" -f $_, [Environment]::NewLine) }
    $rcRunner = $LASTEXITCODE
    Stamp "runner rc=$rcRunner; deliver"
    & $py nb_audit_deliver.py --send 2>&1 | ForEach-Object { Append-Log ("{0}{1}" -f $_, [Environment]::NewLine) }
    $rcDeliver = $LASTEXITCODE
    Stamp "deliver rc=$rcDeliver"
} finally {
    Write-State $rcRunner $rcDeliver
}

if ($rcRunner -ne 0) {
    Stamp "FAILED: runner rc=$rcRunner - NO records produced this pass"
}
# Still propagate the code for the day the task is re-pointed at pwsh directly; today the
# launcher discards it, which is exactly why the state file above carries the signal.
if ($rcRunner -ne 0) { exit $rcRunner }
if ($rcDeliver -ne 0) { exit $rcDeliver }
exit 0
