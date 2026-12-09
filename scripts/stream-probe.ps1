param(
  [ValidateSet("scan", "roll")][string]$StreamMode = "scan",
  [ValidateRange(25,35)][int]$Timebase = 25,
  [ValidateRange(1,3600)][int]$Seconds = 30,
  [ValidateRange(5,250)][int]$PollMs = 20,
  [ValidateRange(1,15)][int]$Mask = 3
)
$ErrorActionPreference = "Stop"
if ($StreamMode -eq "roll" -and $Timebase -lt 27) { throw "ROLL requires timebase 27 or greater" }
$bin = Join-Path $PSScriptRoot "..\resources\bin\zw_acq.exe"
if (-not (Test-Path $bin)) { throw "Missing zw_acq.exe; run pnpm build:native" }
$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$logFile = Join-Path (Get-Location).Path "ht6004bx_${StreamMode}_${stamp}.jsonl"
& $bin --mode stream-probe --source hantek --stream-mode $StreamMode --timebase $Timebase --mask $Mask --seconds $Seconds --poll-ms $PollMs | Tee-Object -FilePath $logFile
if ($LASTEXITCODE -ne 0) { throw "Stream probe failed; inspect $logFile" }
Write-Host "Diagnostics saved to $logFile"
