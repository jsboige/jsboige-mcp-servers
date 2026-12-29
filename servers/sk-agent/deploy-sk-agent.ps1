# deploy-sk-agent.ps1 - Déploiement automatisé sk-agent
#
# Issue #475 : sk-agent déploiement + tests intégration 6 machines
#
# Usage : .\deploy-sk-agent.ps1 [-MachineId <string>]
#
# Ce script déploie sk-agent sur la machine locale avec toutes les dépendances.

param(
    [string]$MachineId = $env:COMPUTERNAME.ToLower(),
    [switch]$SkipVenv = $false,
    [switch]$SkipConfig = $false
)

$ErrorActionPreference = "Stop"

# Configuration — dérivés de l'emplacement du script, jamais d'un chemin fixe
# (le clone peut vivre hors C:\dev : D:\dev\roo-extensions, seats cloud, etc.)
$SkAgentDir = $PSScriptRoot
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..\..")).Path
$VenvDir = "$SkAgentDir\venv"
$ConfigFile = "$SkAgentDir\sk_agent_config.json"
$WrapperFile = "$SkAgentDir\sk_agent.ps1"

# Résolution de l'interpréteur — la MÊME règle que run-sk-agent.ps1
# (venv > conda > PATH). Le déploiement doit corriger l'environnement qui sert
# réellement le serveur, pas un autre (#5689).
function Resolve-SkAgentPython {
    param([string]$SkAgentDir)

    $VenvPython = Join-Path $SkAgentDir "venv\Scripts\python.exe"
    if (Test-Path $VenvPython) {
        return @{ Path = $VenvPython; IsVenv = $true }
    }
    $CondaPython = Join-Path $env:USERPROFILE "miniconda3\python.exe"
    if (Test-Path $CondaPython) {
        return @{ Path = $CondaPython; IsVenv = $false }
    }
    $SystemPython = Get-Command python -ErrorAction SilentlyContinue
    if ($SystemPython) {
        $SystemPath = $SystemPython.Path
        if (-not $SystemPath) { $SystemPath = $SystemPython.Source }
        if ($SystemPath) { return @{ Path = $SystemPath; IsVenv = $false } }
        return @{ Path = "python"; IsVenv = $false }
    }
    return $null
}

Write-Host "========================================" -ForegroundColor Cyan
Write-Host " sk-agent Deployment - $MachineId" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

# 1. Vérifier Python
Write-Host "[1/5] Checking Python..." -ForegroundColor Yellow
try {
    $pythonVersion = python --version 2>&1
    Write-Host "  ✓ Python: $pythonVersion" -ForegroundColor Green
} catch {
    Write-Error "Python not found. Please install Python 3.11+"
    exit 1
}

# 2. Créer venv si nécessaire
if (-not $SkipVenv) {
    Write-Host "[2/5] Setting up virtual environment..." -ForegroundColor Yellow
    if (-not (Test-Path $VenvDir)) {
        Write-Host "  Creating venv..." -ForegroundColor Cyan
        python -m venv $VenvDir
        Write-Host "  ✓ Venv created" -ForegroundColor Green
    } else {
        Write-Host "  ✓ Venv already exists" -ForegroundColor Green
    }
} else {
    Write-Host "[2/5] Skipping venv creation (-SkipVenv)" -ForegroundColor Gray
}

# 3. Installer les dépendances — requirements.txt EST la liste (#5689)
#
# Avant : six paquets écrits à la main, installés seulement si `semantic-kernel`
# était absent. Le fichier en déclare dix : un siège qui déployait aujourd'hui
# en manquait quatre (uvicorn, PyMuPDF, python-docx, pydantic), sans que rien
# ne le dise. La liste est donc lue DANS le fichier, à chaque passage.
Write-Host "[3/6] Installing dependencies from requirements.txt..." -ForegroundColor Yellow
$RequirementsFile = "$SkAgentDir\requirements.txt"
if (-not (Test-Path $RequirementsFile)) {
    throw "requirements.txt absent: $RequirementsFile"
}

$Python = Resolve-SkAgentPython -SkAgentDir $SkAgentDir
if ($null -eq $Python) {
    throw "no python found (venv, miniconda3, PATH)"
}
$PythonLabel = if ($Python.IsVenv) { " (venv)" } else { " (outside a venv: --user)" }
Write-Host "  Interpreter: $($Python.Path)$PythonLabel" -ForegroundColor Gray

$InstallArgs = @("-m", "pip", "install")
if (-not $Python.IsVenv) { $InstallArgs += "--user" }
$InstallArgs += @("-r", $RequirementsFile)
& $Python.Path @InstallArgs
if ($LASTEXITCODE -ne 0) {
    throw "pip install -r requirements.txt failed (exit $LASTEXITCODE)"
}
Write-Host "  ✓ Dependencies installed from requirements.txt" -ForegroundColor Green

# 3b. Venv dédié markitdown (#3411) — markitdown-mcp exige mcp>=2.1.1 ; le venv
# principal reste sous mcp<2 (sk_agent.py utilise l'API mcp 1.x,
# mcp.server.fastmcp, retirée en 2.x — plafond explicite dans requirements.txt).
# Serveur stdio séparé : aucune bibliothèque partagée, l'isolement ne coûte rien.
$MarkitdownVenv = "$SkAgentDir\venv-markitdown"
if (-not $SkipVenv) {
    # pip.exe (pas le répertoire) : un venv cassé en cours de création doit se refaire
    if (-not (Test-Path "$MarkitdownVenv\Scripts\pip.exe")) {
        Write-Host "  Creating venv-markitdown..." -ForegroundColor Cyan
        python -m venv $MarkitdownVenv --clear
        if ($LASTEXITCODE -ne 0) { throw "venv-markitdown creation failed (exit $LASTEXITCODE)" }
    }
    & "$MarkitdownVenv\Scripts\pip.exe" install -q -r "$SkAgentDir\requirements-markitdown.txt"
    if ($LASTEXITCODE -ne 0) { throw "venv-markitdown pip install failed (exit $LASTEXITCODE)" }
    Write-Host "  ✓ venv-markitdown ready (markitdown MCP)" -ForegroundColor Green
}

# 4. Vérifier l'état réel — dependencies_unmet (#5689)
#
# Le même code que diagnostics() : la liste est relue dans l'environnement qui
# vient d'être installé, et le déploiement échoue si une bibliothèque déclarée
# manque. Un état INCONNU (fichier illisible) échoue aussi : inconnu n'est pas
# « rien ne manque ».
Write-Host "[4/6] Checking dependencies_unmet..." -ForegroundColor Yellow
& $Python.Path "$SkAgentDir\sk_agent_dependencies.py" --requirements "$RequirementsFile"
$DependencyExit = $LASTEXITCODE
if ($DependencyExit -eq 1) {
    throw "dependencies_unmet is not empty: this environment does not satisfy requirements.txt (the unmet lines are above)"
}
if ($DependencyExit -eq 2) {
    throw "the dependency state is unknown (requirements.txt unreadable or unparsable): the deploy cannot be declared green"
}
if ($DependencyExit -ne 0) {
    throw "the dependency check failed (exit $DependencyExit)"
}
Write-Host "  ✓ Every declared library is installed and satisfies its version" -ForegroundColor Green

# 5. Créer la config si nécessaire
if (-not $SkipConfig) {
    Write-Host "[5/6] Setting up configuration..." -ForegroundColor Yellow

    # ms#1519: source de vérité unique — servir le template TRACKÉ quand il est présent.
    # Avant : hash inline figé à l'ère glm-4.6v, un siège neuf démarrait avec des modèles
    # obsolètes sans que personne ne le voie.
    $TemplateFile = Join-Path $SkAgentDir "sk_agent_config.template.json"

    # Repli inline DERNIER RECOURS (template absent) — roster courant aligné sur le template
    # v2 (ms#1519 : directive user 25/10 — pas de vieux noms de modèles qui traînent).
    $ConfigTemplate = @{
        default_ask_model = "glm-5.3"
        default_vision_model = "swift-1.5-27b"
        max_recursion_depth = 2
        models = @(
            @{
                id = "glm-5.3"
                enabled = $true
                base_url = '${HUB_BASE_URL}'
                api_key = ""  # À remplir
                model_id = "glm-5.3"
                vision = $false
                description = "Text model (GLM-5.3 via routeur myia)"
                context_window = 200000
            },
            @{
                id = "glm-5.3-flash"
                enabled = $true
                base_url = '${HUB_BASE_URL}'
                api_key = ""  # À remplir
                model_id = "glm-5.3-flash"
                vision = $false
                description = "Fast text (GLM-5.3-flash via routeur myia)"
                context_window = 131072
            },
            @{
                id = "swift-1.5-27b"
                enabled = $true
                base_url = "https://api.medium.text-generation-webui.myia.io/v1"
                api_key = ""  # À remplir
                model_id = "swift-1.5-27b"
                vision = $true
                description = "Vision model (Swift-1.5-27B via myia.io)"
                context_window = 262144
            }
        )
    }

    if (Test-Path $ConfigFile) {
        Write-Host "  ✓ Config already exists" -ForegroundColor Green
    } elseif (Test-Path $TemplateFile) {
        Write-Host "  Creating config from tracked template..." -ForegroundColor Cyan
        Copy-Item -Path $TemplateFile -Destination $ConfigFile
        Write-Host "  ⚠ Config created from template - PLEASE EDIT API KEYS: $ConfigFile" -ForegroundColor Yellow
    } else {
        Write-Host "  ⚠ sk_agent_config.template.json ABSENT - using refreshed inline fallback (ms#1519)" -ForegroundColor Yellow
        $ConfigTemplate | ConvertTo-Json -Depth 10 | Set-Content $ConfigFile -Encoding UTF8
        Write-Host "  ⚠ Config created (inline fallback) - PLEASE EDIT API KEYS: $ConfigFile" -ForegroundColor Yellow
    }
} else {
    Write-Host "[5/6] Skipping config creation (-SkipConfig)" -ForegroundColor Gray
}

# 5. Créer le wrapper PowerShell si nécessaire
Write-Host "[6/6] Setting up PowerShell wrapper..." -ForegroundColor Yellow

$WrapperContent = @'
# sk_agent.ps1 - Wrapper PowerShell pour sk-agent
# Évite la pollution stdout qui casse le handshake MCP

$ErrorActionPreference = "Stop"

$scriptPath = Split-Path -Parent $MyInvocation.MyCommand.Path
$pythonExe = Join-Path $scriptPath "venv\Scripts\python.exe"
$skAgentPy = Join-Path $scriptPath "sk_agent.py"

if (-not (Test-Path $pythonExe)) {
    Write-Error "Python venv not found at: $pythonExe"
    exit 1
}

# Exécuter sk-agent en redirigeant stdout vers stderr pour les logs
& $pythonExe $skAgentPy @args 2>&1 | ForEach-Object {
    if ($_ -is [string]) {
        # Les messages JSON vont sur stdout, les logs sur stderr
        if ($_.StartsWith('{') -or $_.StartsWith('[')) {
            Write-Output $_  # stdout pour JSON-RPC
        } else {
            Write-Error $_  # stderr pour les logs
        }
    } else {
        Write-Output $_
    }
}
'@

if (-not (Test-Path $WrapperFile)) {
    Write-Host "  Creating wrapper..." -ForegroundColor Cyan
    Set-Content $WrapperFile $WrapperContent -Encoding UTF8
    Write-Host "  ✓ Wrapper created" -ForegroundColor Green
} else {
    Write-Host "  ✓ Wrapper already exists" -ForegroundColor Green
}

# Résumé
Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host " Deployment Summary" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "Machine: $MachineId" -ForegroundColor White
Write-Host "Sk-agent dir: $SkAgentDir" -ForegroundColor White
Write-Host "Venv: $VenvDir" -ForegroundColor White
Write-Host "Config: $ConfigFile" -ForegroundColor White
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Yellow
Write-Host "1. Edit API keys in: $ConfigFile" -ForegroundColor White
Write-Host "2. Add to ~/.claude.json:" -ForegroundColor White
# Chemins réels du déploiement, backslashes doublés pour JSON valide
$SampleCommand = ("$VenvDir\Scripts\python.exe").Replace('\', '\\')
$SampleArgs = ("$SkAgentDir\sk_agent.py").Replace('\', '\\')
$SampleConfig = ("$ConfigFile").Replace('\', '\\')
Write-Host '   "sk-agent": {' -ForegroundColor Gray
Write-Host "     `"command`": `"$SampleCommand`"," -ForegroundColor Gray
Write-Host "     `"args`": [`"$SampleArgs`"]," -ForegroundColor Gray
Write-Host "     `"env`": { `"SK_AGENT_CONFIG`": `"$SampleConfig`" }" -ForegroundColor Gray
Write-Host '   }' -ForegroundColor Gray
Write-Host "3. Restart VS Code" -ForegroundColor White
Write-Host ""
