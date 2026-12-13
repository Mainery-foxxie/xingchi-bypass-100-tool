$ErrorActionPreference = 'Stop'
$portNumber = if ($env:PORT) { [int]$env:PORT } else { 8787 }
$healthUrl = "http://127.0.0.1:$portNumber/health"
try {
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
    if ($health.service -eq 'xingchi-local-proxy' -and $health.ok) {
        Write-Output "Xingchi proxy is already running on port $portNumber."
        exit 0
    }
    throw 'A different service is using the proxy port.'
} catch {
    if ($_.Exception.Message -eq 'A different service is using the proxy port.') { throw }
}

$nodeCommand = (Get-Command node -ErrorAction Stop).Source
$proxyFile = Join-Path $PSScriptRoot 'proxy.mjs'
$proxyProcess = Start-Process -FilePath $nodeCommand -ArgumentList @('"' + $proxyFile + '"') `
    -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $PSScriptRoot 'proxy.log') `
    -RedirectStandardError (Join-Path $PSScriptRoot 'proxy.err.log')
$proxyProcess.Id | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'proxy.pid')

for ($attemptNumber = 0; $attemptNumber -lt 30; $attemptNumber++) {
    if ($proxyProcess.HasExited) { throw 'Proxy exited. Check proxy.err.log.' }
    try {
        $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 1
        if ($health.service -eq 'xingchi-local-proxy' -and $health.ok) {
            Write-Output "Xingchi proxy is running at http://127.0.0.1:$portNumber (PID $($proxyProcess.Id))."
            exit 0
        }
    } catch {}
    Start-Sleep -Milliseconds 100
}
throw 'Proxy did not become ready. Check proxy.err.log.'
