# OpenPresence — one-shot setup for Windows.
#
#   Right-click -> "Run with PowerShell", or from a terminal:
#     powershell -ExecutionPolicy Bypass -File setup.ps1
#
# It installs Node.js if it is missing, then runs the cross-platform installer
# which takes care of everything else (dependencies, browser, Claude login).
$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

Write-Host ""
Write-Host "OpenPresence setup (Windows)" -ForegroundColor Cyan
Write-Host ""

function Have($cmd) { $null -ne (Get-Command $cmd -ErrorAction SilentlyContinue) }

function Refresh-Path {
  $machine = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [System.Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$machine;$user"
}

if (-not (Have node)) {
  Write-Host "Node.js not found - attempting to install it automatically..." -ForegroundColor Yellow
  if (Have winget) {
    try {
      winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements --silent
    } catch { Write-Host "winget install failed: $_" -ForegroundColor Yellow }
  } elseif (Have choco) {
    try { choco install nodejs-lts -y } catch { Write-Host "choco install failed: $_" -ForegroundColor Yellow }
  } else {
    Write-Host "Neither winget nor Chocolatey is available to auto-install Node." -ForegroundColor Yellow
  }
  Refresh-Path
}

if (-not (Have node)) {
  Write-Host ""
  Write-Host "Could not install Node.js automatically." -ForegroundColor Red
  Write-Host "Install Node 24+ from https://nodejs.org (the LTS installer), then re-run:  .\setup.ps1"
  exit 1
}

Write-Host ("Node " + (node -v) + " is ready. Continuing...") -ForegroundColor Green

node scripts/setup.mjs
