# Run from the Yearbe project as the Windows account that owns the files.
# powershell -NoProfile -ExecutionPolicy Bypass -File scripts\installCJPublicSyncSchedule.ps1
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$worker = Join-Path $root "scripts\syncCJPublicBatch.js"
if (-not (Test-Path $worker)) { throw "Missing batch worker" }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$taskName = "Yearbe-CJ-Public-Catalogue-Sync"
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
  Write-Host "Task already exists; nothing changed."
  exit 0
}
$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $worker + '" --apply --max 3') -WorkingDirectory $root
# RepetitionInterval and RepetitionDuration are supported with -Once,
# not with the -Daily parameter set on Windows PowerShell ScheduledTasks.
# Start five minutes after installation; repeat hourly for ten years.
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) `
  -RepetitionInterval (New-TimeSpan -Hours 1) `
  -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -StartWhenAvailable -AllowStartIfOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel LeastPrivilege
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description "Yearbe CJ preview-only public catalogue refresh; three products hourly; no payments"
Write-Host "Installed scheduled task: $taskName"
Write-Host "Starts in about five minutes; repeats hourly while signed in and awake (10-year trigger)."
Write-Host "No secret values are written to task arguments."
