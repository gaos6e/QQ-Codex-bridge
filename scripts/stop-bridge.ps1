#Requires -Version 7.0
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot

$processes = @(
  Get-CimInstance Win32_Process |
    Where-Object {
      $_.CommandLine -and
      $_.CommandLine -like "*$projectRoot*" -and
      ($_.CommandLine -like "*src/index.ts*" -or $_.CommandLine -like "*tsx*")
    }
)

if ($processes.Count -eq 0) {
  Write-Host "qq-codex-bridge is not running."
  exit 0
}

foreach ($process in $processes) {
  Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
}

Write-Host "Stopped qq-codex-bridge process(es): $($processes.ProcessId -join ', ')"
