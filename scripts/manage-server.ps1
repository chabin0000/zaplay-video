[CmdletBinding()]
param(
    [ValidateSet('status', 'start', 'stop', 'restart')]
    [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $project '.runtime'
$stateFile = Join-Path $runtime 'server.json'
$serverUrl = 'http://127.0.0.1:4173/'
$relayFile = Join-Path $runtime 'gas-bridge.json'

function Get-ServerProcess {
    if (-not (Test-Path -LiteralPath $stateFile)) { return }
    $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    $process = Get-Process -Id $state.pid -ErrorAction SilentlyContinue
    if (-not $process -or $process.HasExited) { return }
    $startTime = $process.StartTime
    if ($startTime -and $startTime.ToUniversalTime().Ticks.ToString() -eq $state.startedAt -and -not $process.HasExited) {
        return $process
    }
}

function Get-ServerHealth($Process) {
    if (-not $Process -or $Process.HasExited) { return }
    try {
        $health = Invoke-RestMethod -Uri ($serverUrl + 'api/health') -TimeoutSec 2
        if ($health.service -eq 'zaplay-video' -and $health.pid -eq $Process.Id) { return $health }
    } catch { return }
}

function Stop-ServerProcess($Process) {
    if (-not $Process -or $Process.HasExited) { return }
    try { $Process.Kill() } catch {
        if (-not $Process.HasExited) { throw }
    }
    if (-not $Process.WaitForExit(10000)) { throw 'The video server did not stop.' }
}

function Stop-VideoServer {
    Stop-ServerProcess (Get-ServerProcess)
    if (Test-Path -LiteralPath $stateFile) { Remove-Item -LiteralPath $stateFile }
}

function Start-VideoServer {
    $process = Get-ServerProcess
    if (Get-ServerHealth $process) { return }
    if ($process -and -not $process.HasExited) { throw 'The video server process exists but is unresponsive. Restart it to recover.' }

    $node = (Get-Command node.exe).Source
    $vite = Join-Path $project 'node_modules/vite/bin/vite.js'
    if (-not (Test-Path -LiteralPath $vite)) { throw 'Install the project dependencies with pnpm install.' }
    $null = Get-Command yt-dlp.exe
    $null = Get-Command ffmpeg.exe
    $null = Get-Command ffprobe.exe
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null

    $previousApi = $env:VITE_SEARCH_API_URL
    try {
        $env:VITE_SEARCH_API_URL = '/api/search'
        $buildLog = Join-Path $runtime 'build.log'
        & $node $vite build --outDir '.runtime/site' --emptyOutDir > $buildLog
        if ($LASTEXITCODE -ne 0) { throw "Build failed. See $buildLog" }
    } finally {
        $env:VITE_SEARCH_API_URL = $previousApi
    }

    $process = Start-Process -FilePath $node -ArgumentList 'scripts/local-server.mjs' -WorkingDirectory $project `
        -RedirectStandardOutput (Join-Path $runtime 'server.log') `
        -RedirectStandardError (Join-Path $runtime 'server-error.log') -WindowStyle Hidden -PassThru
    try {
        $startTime = $process.StartTime
        if (-not $startTime -or $process.HasExited) { throw "Video server exited during startup. See $runtime\server-error.log" }
        @{ pid = $process.Id; startedAt = $startTime.ToUniversalTime().Ticks.ToString() } |
            ConvertTo-Json -Compress | Set-Content -LiteralPath $stateFile -Encoding UTF8
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            if ($process.HasExited) { break }
            if (Get-ServerHealth $process) { return }
            Start-Sleep -Milliseconds 250
        }
        throw "Video server failed to start. See $runtime\server-error.log"
    } catch {
        Stop-ServerProcess $process
        if (Test-Path -LiteralPath $stateFile) { Remove-Item -LiteralPath $stateFile }
        throw
    }
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\ZAPLAY-VIDEO-Server-Control')
$locked = $false
Push-Location -LiteralPath $project
try {
    try { $locked = $mutex.WaitOne(20000) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another video server operation is still in progress.' }
    if ($Action -in 'stop', 'restart') { Stop-VideoServer }
    if ($Action -in 'start', 'restart') { Start-VideoServer }
    $process = Get-ServerProcess
    $health = Get-ServerHealth $process
    $running = $null -ne $health
    if ($process -and -not $running -and -not $process.HasExited) { throw 'The video server process is unresponsive.' }
    $connected = $false
    $address = $serverUrl
    if ($running -and (Test-Path -LiteralPath $relayFile)) {
        $configuration = Get-Content -LiteralPath $relayFile -Raw | ConvertFrom-Json
        if ($configuration.appsScriptUrl -match '^https://script\.google\.com/macros/s/[A-Za-z0-9_-]+/exec$') {
            $connected = $health.remoteConnected -eq $true
            if ($connected) { $address = $configuration.appsScriptUrl }
        }
    }
    @{ running = $running; paused = -not $running; port = 4173; url = $address; localOnly = -not $connected; externalReady = $connected } |
        ConvertTo-Json -Compress
} finally {
    Pop-Location
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
