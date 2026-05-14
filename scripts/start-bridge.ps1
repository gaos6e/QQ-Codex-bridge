#Requires -Version 7.0
[CmdletBinding()]
param(
  [switch]$Foreground
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $projectRoot "logs"

function Get-BridgeProcess {
  Get-CimInstance Win32_Process |
    Where-Object {
      $_.CommandLine -and
      $_.CommandLine -like "*$projectRoot*" -and
      ($_.CommandLine -like "*src/index.ts*" -or $_.CommandLine -like "*tsx*")
    }
}

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$existing = @(Get-BridgeProcess)
if ($existing.Count -gt 0) {
  Write-Host "qq-codex-bridge is already running: $($existing.ProcessId -join ', ')"
  exit 0
}

if ($Foreground) {
  Set-Location -LiteralPath $projectRoot
  & npm.cmd run dev
  exit $LASTEXITCODE
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$outLog = Join-Path $logDir "bridge-$stamp.out.log"
$errLog = Join-Path $logDir "bridge-$stamp.err.log"
$node = (Get-Command node.exe).Source
$tsxCli = Join-Path $projectRoot "node_modules\tsx\dist\cli.mjs"
if (-not (Test-Path -LiteralPath $tsxCli)) {
  throw "tsx CLI not found: $tsxCli"
}

$process = Start-Process -FilePath $node `
  -ArgumentList @($tsxCli, "src/index.ts") `
  -WorkingDirectory $projectRoot `
  -WindowStyle Hidden `
  -RedirectStandardOutput $outLog `
  -RedirectStandardError $errLog `
  -PassThru

Write-Host "Started qq-codex-bridge PID=$($process.Id)"
Write-Host "stdout=$outLog"
Write-Host "stderr=$errLog"
