#Requires -Version 7.0
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $projectRoot "logs"

$processes = @(
  Get-CimInstance Win32_Process |
    Where-Object {
      $_.CommandLine -and
      $_.CommandLine -like "*$projectRoot*" -and
      ($_.CommandLine -like "*src/index.ts*" -or $_.CommandLine -like "*tsx*")
    } |
    Select-Object ProcessId, Name, CommandLine
)

Write-Host "== Scheduled tasks =="
Get-ScheduledTask -TaskName "NapCat Hidden", "qq-codex-bridge" -ErrorAction SilentlyContinue |
  Select-Object TaskName, State |
  Format-Table -AutoSize

Write-Host ""
Write-Host "== Bridge process =="
if ($processes.Count -eq 0) {
  Write-Host "qq-codex-bridge is not running."
} else {
  $processes | Format-Table -AutoSize
}

Write-Host ""
Write-Host "== Latest bridge log =="
if (Test-Path -LiteralPath $logDir) {
  $latestLog = Get-ChildItem -LiteralPath $logDir -Filter "bridge-*.out.log" -File |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
  if ($latestLog) {
    Write-Host $latestLog.FullName
    Get-Content -LiteralPath $latestLog.FullName -Tail 20
  } else {
    Write-Host "No bridge stdout log found."
  }
} else {
  Write-Host "No logs directory found."
}
