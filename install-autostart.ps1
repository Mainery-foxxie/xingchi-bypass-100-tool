$ErrorActionPreference = 'Stop'

$taskName = 'XingchiLocalProxy'
$proxyFile = Join-Path $PSScriptRoot 'proxy.mjs'
if (-not (Test-Path -LiteralPath $proxyFile)) { throw "Missing $proxyFile" }
$nodeCommand = (Get-Command node -ErrorAction Stop).Source

# Run node directly, so the task instance is the proxy itself. If node exits,
# the task completes and the one-minute trigger starts it again.
$action = New-ScheduledTaskAction -Execute $nodeCommand `
    -Argument ('"{0}"' -f $proxyFile) `
    -WorkingDirectory $PSScriptRoot

# Start immediately at logon...
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"

# ...and re-check every minute, so a crashed or killed proxy comes back on its own.
# start-proxy.ps1 is idempotent: it exits early when /health already reports the proxy.
$repeatTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 1) `
    -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -DontStopOnIdleEnd `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" `
    -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName `
    -Action $action `
    -Trigger @($logonTrigger, $repeatTrigger) `
    -Settings $settings `
    -Principal $principal `
    -Description 'Keeps the Xingchi local proxy (127.0.0.1:8787) running for OpenCode.' `
    -Force | Out-Null

Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 2

$info = Get-ScheduledTask -TaskName $taskName
$last = Get-ScheduledTaskInfo -TaskName $taskName
Write-Output "Task '$taskName' registered: state=$($info.State), lastResult=$($last.LastTaskResult)"
