<#
.SYNOPSIS
  Starts every game server that runs through signalling, at Windows logon (task "Game Servers (signalling)").
.DESCRIPTION
  The signalling server itself starts from the "GameTracker Discovery" task (the Control Center). This script starts
  the game servers behind it: Pocket Rivals, Mirror Maze, Offroader, RPS and Wobble Wars. Each serve-<game>.ps1 Start
  launches that game's supervisor, which keeps its server and its Cloudflare quick tunnel alive and publishes the
  current address at https://discovery.chilloutgamestudio.com/<game>.json. Start does nothing when the supervisor is
  already running, so running this script twice is safe.

  Pocket Rivals runs in Docker. Docker Desktop starts at logon by itself and its containers restart on their own
  (restart: unless-stopped); the Pocket Rivals supervisor waits for the stack before opening its tunnel. Once the
  stack answers, this script also starts the Pocket Rivals demo bots, unless they are already running.

  Log: <GameTracker>\.logs\game-servers-autostart.log
.PARAMETER Games
  Which game servers to start. Default: all five.
.PARAMETER NoBots
  Don't start the Pocket Rivals demo bots.
.PARAMETER PocketRivalsServer
  The Pocket Rivals server folder (holds scripts/device/bots.mjs).
#>
[CmdletBinding()]
param(
    [string[]]$Games = @('pocketrivals', 'mirrormaze', 'offroader', 'rps', 'wobblewars'),
    [switch]$NoBots,
    [string]$PocketRivalsServer = 'H:\Works\ChilloutGames\2026\November\PocketRivals\server\nakama',
    [int]$BotsPerGame = 2
)
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $PSCommandPath
$logDir = Join-Path (Split-Path -Parent $here) '.logs'
[void][IO.Directory]::CreateDirectory($logDir)
$log = Join-Path $logDir 'game-servers-autostart.log'

function Write-Log([string]$message) {
    if ((Test-Path -LiteralPath $log) -and ((Get-Item -LiteralPath $log).Length -gt 512KB)) {
        Move-Item -LiteralPath $log -Destination "$log.1" -Force -ErrorAction SilentlyContinue
    }
    [IO.File]::AppendAllText($log, ('{0} {1}{2}' -f (Get-Date -Format o), $message, [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
}

Write-Log "start: games=$($Games -join ',') bots=$(-not $NoBots)"
$ps = (Get-Process -Id $PID).Path

foreach ($game in $Games) {
    $serve = Join-Path $here "serve-$game.ps1"
    if (-not (Test-Path -LiteralPath $serve)) { Write-Log "${game}: no $serve, skipped"; continue }
    try {
        # Start launches a long-lived supervisor that inherits our handles: read its answer from a file and wait for
        # the Start process alone (a pipe would never close, and Start-Process -Wait waits for the whole tree).
        $out = Join-Path $env:TEMP "game-servers-$game-start.txt"
        $p = Start-Process -FilePath $ps -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$serve`"", '-Action', 'Start') `
            -WindowStyle Hidden -PassThru -RedirectStandardOutput $out -RedirectStandardError "$out.err"
        [void]$p.WaitForExit(120000)
        $result = (Get-Content -LiteralPath $out -Raw -ErrorAction SilentlyContinue) + (Get-Content -LiteralPath "$out.err" -Raw -ErrorAction SilentlyContinue)
        $state = ([regex]::Match([string]$result, '"state"\s*:\s*"([^"]+)"')).Groups[1].Value
        Write-Log "${game}: Start -> $(if ($state) { $state } else { ($result -replace '\s+', ' ').Trim() })"
    } catch {
        Write-Log "${game}: Start failed: $_"
    }
}

if ($NoBots -or -not ($Games -contains 'pocketrivals')) { Write-Log 'done (no bots)'; exit 0 }

$bots = Join-Path $PocketRivalsServer 'scripts\device\bots.mjs'
if (-not (Test-Path -LiteralPath $bots)) { Write-Log "bots: no $bots, skipped"; exit 0 }
$running = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*bots.mjs*' })
if ($running.Count -gt 0) { Write-Log "bots: already running (PID $($running[0].ProcessId))"; exit 0 }

# The bots play through the Pocket Rivals edge on this PC: wait until the stack answers (Docker can take minutes).
$ready = $false
for ($i = 0; $i -lt 120; $i++) {
    try { if ((Invoke-WebRequest -Uri 'http://127.0.0.1:7370/healthz' -TimeoutSec 4 -UseBasicParsing).StatusCode -eq 200) { $ready = $true; break } } catch {}
    Start-Sleep -Seconds 5
}
if (-not $ready) { Write-Log 'bots: the Pocket Rivals stack did not answer within 10 minutes, bots not started'; exit 1 }

$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { Write-Log 'bots: node.exe not found, bots not started'; exit 1 }
$runtime = Join-Path $here 'pocketrivals-runtime'
[void][IO.Directory]::CreateDirectory($runtime)
# A year of minutes: the bots run until the PC shuts down.
$proc = Start-Process -FilePath $node -ArgumentList @('scripts/device/bots.mjs', '--per-game', $BotsPerGame, '--minutes', 525600) `
    -WorkingDirectory $PocketRivalsServer -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $runtime 'bots.log') -RedirectStandardError (Join-Path $runtime 'bots.error.log')
Write-Log "bots: started (PID $($proc.Id)), $BotsPerGame per game, log $runtime\bots.log"
Write-Log 'done'
