<#
.SYNOPSIS
    One-command install of the Pilot CLI (Windows).

.DESCRIPTION
    Install the published Pilot CLI package globally, then run `pilot` to
    start the server (same as `pilot serve`).

        irm https://download.medpilot.cc/pilot/cli/install.ps1 | iex

    Requires Node.js 22.12 or newer. This file stays ASCII-only on purpose:
    Windows PowerShell 5.1 mis-decodes UTF-8 script bodies without a BOM.

.PARAMETER BaseUrl
    Where latest.json and the tarball live. Defaults to
    https://download.medpilot.cc/pilot/cli (env PILOT_CLI_BASE_URL also works).

.PARAMETER Tarball
    Install this local pilot-agent-<version>.tgz instead of downloading one
    (offline installs and self-tests).

.EXAMPLE
    irm https://download.medpilot.cc/pilot/cli/install.ps1 | iex

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\install.ps1
#>
[CmdletBinding()]
param(
    [string]$BaseUrl = '',
    [string]$Tarball = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if (-not $BaseUrl) {
    $BaseUrl = if ($env:PILOT_CLI_BASE_URL) { $env:PILOT_CLI_BASE_URL } else { 'https://download.medpilot.cc/pilot/cli' }
}
$BaseUrl = $BaseUrl.TrimEnd('/')

function Fail([string]$message) {
    Write-Host "[FAIL] $message" -ForegroundColor Red
    throw $message
}

function Ok([string]$message) {
    Write-Host "[ OK ] $message" -ForegroundColor Green
}

# ---------- 1. Node.js 22.12+ ----------

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Fail 'Node.js was not found. Install Node.js 22.12 or newer from https://nodejs.org/ and run this again.'
}
$nodeVersion = & node -p 'process.versions.node'
$parts = $nodeVersion.Split('.')
$major = [int]$parts[0]
$minor = [int]$parts[1]
if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 12)) {
    Fail "Node.js $nodeVersion is too old. Version 22.12 or newer is required."
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Fail 'npm was not found (it normally ships with Node.js).'
}

# ---------- 2. Download and verify ----------

$tmpDir = ''
$tgz = ''
$version = ''
try {
    if ($Tarball) {
        if (-not (Test-Path $Tarball)) { Fail "Tarball not found: $Tarball" }
        $tgz = (Resolve-Path $Tarball).Path
        $version = 'local'
        Write-Host "Using local tarball: $tgz"
    } else {
        $manifestUrl = "$BaseUrl/latest.json"
        try {
            $manifest = Invoke-WebRequest -Uri $manifestUrl -UseBasicParsing | Select-Object -ExpandProperty Content | ConvertFrom-Json
        } catch {
            Fail "Could not download the release manifest: $manifestUrl ($($_.Exception.Message))"
        }
        $version = "$($manifest.version)"
        $url = "$($manifest.url)"
        $expectedSha = "$($manifest.sha256)".ToLower()
        if (-not $url) { Fail "The release manifest has no download url: $manifestUrl" }

        $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ("pilot-cli-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
        New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
        $tgz = Join-Path $tmpDir (Split-Path -Leaf $url)

        Write-Host "Downloading Pilot CLI $version ..."
        Invoke-WebRequest -Uri $url -OutFile $tgz -UseBasicParsing

        if ($expectedSha) {
            $actual = (Get-FileHash -Algorithm SHA256 -Path $tgz).Hash.ToLower()
            if ($actual -ne $expectedSha) {
                Fail "Tarball SHA-256 mismatch: got $actual, manifest says $expectedSha"
            }
            Ok 'SHA-256 verified'
        }
    }

    # ---------- 3. Install globally ----------

    Write-Host 'Installing to the global npm directory ...'
    & npm install -g $tgz --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) {
        Fail 'npm install -g failed. Check your npm permissions, then retry.'
    }
} finally {
    if ($tmpDir) { Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue }
}

# ---------- 4. Confirm the command works ----------

$pilot = Get-Command pilot -ErrorAction SilentlyContinue
if (-not $pilot) {
    $prefix = (& npm config get prefix).Trim()
    Fail "Installed, but the pilot command is not on PATH yet. Add $prefix to PATH and reopen the terminal."
}
$installed = (& pilot --version) -join ' '
Ok "Installed: $installed"

Write-Host ''
Write-Host 'Run pilot to start the server (same as pilot serve):'
Write-Host '  pilot                 # current directory as workspace, localhost 127.0.0.1:46231'
Write-Host '  pilot --port 8080     # custom port'
Write-Host '  pilot --server        # allow other machines on the LAN'
Write-Host '  pilot --help          # all options'
