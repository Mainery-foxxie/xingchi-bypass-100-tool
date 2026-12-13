$ErrorActionPreference = 'Stop'
$pidFile = Join-Path $PSScriptRoot 'proxy.pid'
if (-not (Test-Path -LiteralPath $pidFile)) { Write-Output 'No proxy PID file found.'; exit 0 }
$proxyPid = [int](Get-Content -LiteralPath $pidFile)
$proxyFile = Join-Path $PSScriptRoot 'proxy.mjs'
$proxyProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $proxyPid"
if ($proxyProcess) {
    if ($proxyProcess.Name -ne 'node.exe' -or -not $proxyProcess.CommandLine.Contains($proxyFile)) {
        throw 'PID belongs to another process; refusing to stop it.'
    }
    Stop-Process -Id $proxyPid
}
Remove-Item -LiteralPath $pidFile
Write-Output 'Xingchi proxy stopped. Debounced state saves may lose the last 1.5 seconds on a forced Windows stop.'
