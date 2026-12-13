$ErrorActionPreference = 'Stop'

$taskName = 'XingchiLocalProxy'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) {
    Write-Output "Task '$taskName' is not registered."
    exit 0
}

Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
Write-Output "Task '$taskName' removed. The proxy keeps running until you stop it or reboot."
