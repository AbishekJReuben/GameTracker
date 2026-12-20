<#
.SYNOPSIS
  Build (if needed) and run the GameTracker signaling server on port 8080, optionally Cloudflare tunnel.

.DESCRIPTION
  Production entry for discovery.chilloutgamestudio.com — the WebRTC rendezvous server
  that lets the phone companion connect "from anywhere." When launched by the Control
  Center (redirected stdout), parks with Wait-DiscoveryForeground so background jobs survive.

.PARAMETER LocalOnly
  Skip tunnels; serve http://127.0.0.1:8080 only.

.PARAMETER SkipBuild
  Skip cargo build (requires existing signaling/target/release/gametracker-signal.exe).

.PARAMETER UseCustomDomain
  Named Cloudflare tunnel via CLOUDFLARED_TUNNEL_TOKEN.

.PARAMETER SkipTunnel
  Do not start cloudflared (shared tunnel may already run for discovery + other sites).

.PARAMETER AppHostname
  Public hostname for logs and probes. Default: discovery.chilloutgamestudio.com

.PARAMETER Port
  Local signaling port. Default: 8080
#>
[CmdletBinding()]
param(
  [int]$Port = 8080,
  [switch]$LocalOnly,
  [switch]$SkipBuild,
  [switch]$UseCustomDomain,
  [switch]$SkipTunnel,
  [string]$AppHostname = 'discovery.chilloutgamestudio.com'
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$SignalingDir = Join-Path $RepoRoot 'signaling'
# This prepared build includes /offroader as well as discovery/clipboard/voice.
# Its separate target avoids the old running binary locking a source upgrade.
$BuildExe = Join-Path $SignalingDir 'target-offroader\release\gametracker-signal.exe'
$Exe = $BuildExe
Set-Location $RepoRoot

$LogDir = Join-Path $RepoRoot '.logs'
if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$SignalLog = Join-Path $LogDir 'discovery-signal.log'
$StartLog = Join-Path $LogDir 'discovery-start.log'
$TunnelLog = Join-Path $LogDir 'cloudflared-discovery.log'
$HostMeta = Join-Path $LogDir 'discovery-host.log'

function Write-Step { param([string]$Msg) Write-Host "`n=== $Msg ===" -ForegroundColor Cyan }

function Append-DiscoveryLog {
  param([string]$FileName, [string]$Message)
  try {
    $path = Join-Path $LogDir $FileName
    [IO.File]::AppendAllText($path, ("{0} {1}{2}" -f (Get-Date -Format o), $Message, [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
  } catch {}
}

function Wait-DiscoveryForeground {
  $nonInteractive = $false
  try { if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { $nonInteractive = $true } } catch { $nonInteractive = $true }
  if (-not [Environment]::UserInteractive) { $nonInteractive = $true }
  if ($nonInteractive) {
    Write-Host 'Non-interactive host detected (launched by Control Center). Keeping services alive.' -ForegroundColor DarkGray
    Append-DiscoveryLog -FileName 'discovery-start.log' -Message 'Services up; parking non-interactive host so background jobs survive.'
    while ($true) { Start-Sleep -Seconds 3600 }
  } else {
    try { Read-Host | Out-Null } catch {
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message 'Read-Host unavailable; parking host to keep background jobs alive.'
      while ($true) { Start-Sleep -Seconds 3600 }
    }
  }
}

function Test-TcpPort {
  param([int]$ListenPort)
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $c.ReceiveTimeout = 500
    $c.SendTimeout = 500
    $c.Connect('127.0.0.1', $ListenPort)
    $c.Close()
    return $true
  } catch { return $false }
}

function Stop-ProcessOnPort {
  param([int]$ListenPort)
  try {
    $conns = Get-NetTCPConnection -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
      if ($c.OwningProcess -gt 0) {
        $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -match 'gametracker-signal') {
          Write-Host "Stopping stale signaling process on port $ListenPort (PID $($c.OwningProcess))..." -ForegroundColor Yellow
          Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
          Start-Sleep -Seconds 2
        }
      }
    }
  } catch {}
}

function Write-HostMeta {
  param([string]$PublicUrl, [string]$LocalUrl)
  $lines = @(
    "DISCOVERY_PUBLIC_URL=$PublicUrl",
    "DISCOVERY_LOCAL_URL=$LocalUrl",
    "DISCOVERY_APP_HOST=$AppHostname",
    "DISCOVERY_PORT=$Port",
    "Updated=$(Get-Date -Format o)"
  )
  Set-Content -LiteralPath $HostMeta -Value ($lines -join [Environment]::NewLine) -Encoding UTF8
  Append-DiscoveryLog -FileName 'discovery-host.log' -Message "Public=$PublicUrl Local=$LocalUrl"
}

Write-Step "GameTracker Discovery signaling (port $Port)"
Append-DiscoveryLog -FileName 'discovery-start.log' -Message "=== Start-DiscoveryPublic Port=$Port LocalOnly=$LocalOnly SkipBuild=$SkipBuild UseCustomDomain=$UseCustomDomain SkipTunnel=$SkipTunnel ==="

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  Write-Host 'ERROR: cargo (Rust) not found on PATH.' -ForegroundColor Red
  exit 1
}

$needBuild = (-not $SkipBuild) -or (-not (Test-Path -LiteralPath $Exe))
if ($needBuild) {
  Write-Step 'Building signaling server (cargo release)'
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message 'cargo build --release'
  $buildOut = cmd /c "cargo build --release --manifest-path `"$SignalingDir\Cargo.toml`" --target-dir `"$SignalingDir\target-offroader`" 2>&1"
  if ($buildOut) { Add-Content -LiteralPath $SignalLog -Value ($buildOut -join [Environment]::NewLine) }
  if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: cargo build failed (exit $LASTEXITCODE)." -ForegroundColor Red
    exit $LASTEXITCODE
  }
  if (-not (Test-Path -LiteralPath $Exe)) {
    Write-Host "ERROR: Build succeeded but $Exe not found." -ForegroundColor Red
    exit 1
  }
} else {
  Write-Step 'Skipping build (-SkipBuild, binary present)'
}

# Run a deployment copy, so Cargo can replace its build output during the next
# upgrade without Windows refusing because that same executable is running.
$hashAlgorithm=[Security.Cryptography.SHA256]::Create()
$binaryStream=[IO.File]::OpenRead($BuildExe)
try {$binaryHash=([BitConverter]::ToString($hashAlgorithm.ComputeHash($binaryStream))).Replace('-','').ToLowerInvariant()}
finally {$binaryStream.Dispose();$hashAlgorithm.Dispose()}
$deploymentDir=Join-Path $SignalingDir ('offroader-runtime\discovery-bin\'+$binaryHash)
if(-not (Test-Path -LiteralPath $deploymentDir)){[void][IO.Directory]::CreateDirectory($deploymentDir)}
$Exe=Join-Path $deploymentDir 'gametracker-signal.exe'
if(-not (Test-Path -LiteralPath $Exe)){Copy-Item -LiteralPath $BuildExe -Destination $Exe}

Stop-ProcessOnPort -ListenPort $Port
Get-Job -Name 'DiscoverySignal', 'DiscoveryTunnel' -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue

# One clipboard/voice store for every build. Left to itself the relay keeps it
# beside its exe, i.e. in this build's hash folder, so each new build opened an
# empty store numbered from 1: phones and PCs that remembered a higher revision
# then heard nothing on catch-up. The first time, carry over the store the last
# build wrote to (the old relay is stopped above, so its files are settled).
$ClipDataDir = Join-Path $SignalingDir 'offroader-runtime\clip-data'
if (-not (Test-Path -LiteralPath (Join-Path $ClipDataDir 'clip.sqlite'))) {
  $candidates = @(Get-ChildItem -LiteralPath (Join-Path $SignalingDir 'offroader-runtime\discovery-bin') -Directory -ErrorAction SilentlyContinue |
    ForEach-Object { Join-Path $_.FullName 'clip-data' }) + @(Join-Path $SignalingDir 'target\release\clip-data')
  $newest = $candidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'clip.sqlite') } |
    Sort-Object { (Get-ChildItem -LiteralPath $_ -Filter 'clip.sqlite*' | Measure-Object LastWriteTime -Maximum).Maximum } -Descending |
    Select-Object -First 1
  [void][IO.Directory]::CreateDirectory($ClipDataDir)
  if ($newest) {
    Write-Step "Seeding the shared clipboard store from $newest"
    Get-ChildItem -LiteralPath $newest -Force | Where-Object { $_.Name -notlike '*-shm' } |
      Copy-Item -Destination $ClipDataDir -Recurse -Force
    Append-DiscoveryLog -FileName 'discovery-start.log' -Message "Seeded clip-data from $newest"
  }
}

# The Neon Unwind playable ad rides on this server's static folder, at
# /neonunwindad. It is another project's build, copied in rather than kept in
# git, and a client build empties that folder: so every start puts it back.
# Never fatal: discovery starts with or without the ad.
try {
  $adScript = Join-Path $PSScriptRoot 'publish-neonunwind-ad.mjs'
  if ((Test-Path -LiteralPath $adScript) -and (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Step 'Neon Unwind playable ad (/neonunwindad)'
    $adOut = cmd /c "node `"$adScript`" 2>&1"
    if ($adOut) {
      $adOut | ForEach-Object { Write-Host $_ }
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message (($adOut | Select-Object -Last 1) -as [string])
    }
  } else {
    Append-DiscoveryLog -FileName 'discovery-start.log' -Message 'WARN: Neon Unwind ad not published (script or node missing)'
  }
} catch {
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message "WARN: Neon Unwind ad not published: $_"
}

# The Game Ideas Wall (PlayStoreApps/Gap_Research) rides on the same static folder, at
# /gameideas: copied in at every start, like the ad above. Never fatal.
try {
  $ideasScript = Join-Path $PSScriptRoot 'publish-gameideas.mjs'
  if ((Test-Path -LiteralPath $ideasScript) -and (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Step 'Game Ideas Wall (/gameideas)'
    $ideasOut = cmd /c "node `"$ideasScript`" 2>&1"
    if ($ideasOut) {
      $ideasOut | ForEach-Object { Write-Host $_ }
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message (($ideasOut | Select-Object -Last 1) -as [string])
    }
  }
} catch {
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message "WARN: Game Ideas Wall not published: $_"
}

# The CashewSort web demo (December/CashewSort web/dist) rides on the same static folder, at
# /cashewdemo: copied in at every start, like the wall above. Never fatal.
try {
  $cashewScript = Join-Path $PSScriptRoot 'publish-cashewdemo.mjs'
  if ((Test-Path -LiteralPath $cashewScript) -and (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Step 'CashewSort demo (/cashewdemo)'
    $cashewOut = cmd /c "node `"$cashewScript`" 2>&1"
    if ($cashewOut) {
      $cashewOut | ForEach-Object { Write-Host $_ }
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message (($cashewOut | Select-Object -Last 1) -as [string])
    }
  }
} catch {
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message "WARN: CashewSort demo not published: $_"
}

# The cashew sorting game (December/CashewSort sortgame/dist) at /cashewsort: the pages and images ride on the same
# static folder; its kernels' truths go to signaling/cashewsort-runtime for the cashewsort module. Never fatal.
try {
  $sortScript = Join-Path $PSScriptRoot 'publish-cashewsort.mjs'
  if ((Test-Path -LiteralPath $sortScript) -and (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Step 'Cashew sorting game (/cashewsort)'
    $sortOut = cmd /c "node `"$sortScript`" 2>&1"
    if ($sortOut) {
      $sortOut | ForEach-Object { Write-Host $_ }
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message (($sortOut | Select-Object -Last 1) -as [string])
    }
  }
} catch {
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message "WARN: cashew sorting game not published: $_"
}

# The "Chillout for SOLIDWORKS" guide (December/PCDoctor/tutorial), encrypted behind a password, at
# /solidworkspeedupplugin: copied in at every start, like the pages above. Never fatal.
try {
  $swGuideScript = Join-Path $PSScriptRoot 'publish-solidworkspeedup.mjs'
  if ((Test-Path -LiteralPath $swGuideScript) -and (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Step 'SOLIDWORKS guide (/solidworkspeedupplugin)'
    $swGuideOut = cmd /c "node `"$swGuideScript`" 2>&1"
    if ($swGuideOut) {
      $swGuideOut | ForEach-Object { Write-Host $_ }
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message (($swGuideOut | Select-Object -Last 1) -as [string])
    }
  }
} catch {
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message "WARN: SOLIDWORKS guide not published: $_"
}

# The Way (October/OpusPlay the-way/dist), the Gospel-walk book, at /theway: for readers without an Android
# phone. Copied in at every start, like the pages above, only changed files. Never fatal.
try {
  $wayScript = Join-Path $PSScriptRoot 'publish-theway.mjs'
  if ((Test-Path -LiteralPath $wayScript) -and (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Step 'The Way (/theway)'
    $wayOut = cmd /c "node `"$wayScript`" 2>&1"
    if ($wayOut) {
      $wayOut | ForEach-Object { Write-Host $_ }
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message (($wayOut | Select-Object -Last 1) -as [string])
    }
  }
} catch {
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message "WARN: The Way not published: $_"
}

Write-Step 'Starting signaling server (background job)'
$null = Start-Job -Name 'DiscoverySignal' -ScriptBlock {
  param($Binary, $ListenPort, $Log, $ClipDir)
  $env:PORT = "$ListenPort"
  $env:CLIP_DATA_DIR = "$ClipDir"
  & $Binary 2>&1 | ForEach-Object {
    Add-Content -LiteralPath $Log -Value $_
    Write-Output $_
  }
} -ArgumentList $Exe, $Port, $SignalLog, $ClipDataDir

$ready = $false
for ($i = 0; $i -lt 60; $i++) {
  if (Test-TcpPort -ListenPort $Port) { $ready = $true; break }
  Start-Sleep -Seconds 1
}
if (-not $ready) {
  Write-Host "Signaling server did not open port $Port in time. Check $SignalLog or Receive-Job -Name DiscoverySignal -Keep" -ForegroundColor Red
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message "ERROR: port $Port not ready within 60s"
} else {
  Write-Host "Signaling listening on http://127.0.0.1:$Port/health" -ForegroundColor Green
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message "Port $Port ready"
}

$localUrl = "http://127.0.0.1:$Port/"

if ($LocalOnly) {
  Write-HostMeta -PublicUrl $localUrl -LocalUrl $localUrl
  Write-Step 'Local-only mode'
  Write-Host "Open: $localUrl" -ForegroundColor Green
  Wait-DiscoveryForeground
  exit 0
}

if ($UseCustomDomain -and -not $SkipTunnel) {
  $tunnelToken = [Environment]::GetEnvironmentVariable('CLOUDFLARED_TUNNEL_TOKEN', 'User')
  if (-not $tunnelToken) { $tunnelToken = [Environment]::GetEnvironmentVariable('CLOUDFLARED_TUNNEL_TOKEN', 'Machine') }
  if (-not $tunnelToken) {
    Write-Host 'Missing CLOUDFLARED_TUNNEL_TOKEN. Set it or use -SkipTunnel if a shared cloudflared already serves discovery.*' -ForegroundColor Yellow
    Append-DiscoveryLog -FileName 'discovery-start.log' -Message 'WARN: no CLOUDFLARED_TUNNEL_TOKEN'
  } else {
    $existing = @(Get-Process -Name 'cloudflared' -ErrorAction SilentlyContinue)
    if ($existing.Count -gt 0) {
      Write-Step 'Cloudflare tunnel already running'
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message "cloudflared already running ($($existing.Count) process(es))"
    } else {
      Write-Step 'Starting named Cloudflare tunnel'
      $null = Start-Job -Name 'DiscoveryTunnel' -ScriptBlock {
        param($R, $Tok, $L)
        $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
        $u = [Environment]::GetEnvironmentVariable('Path', 'User')
        if ($m -and $u) { $env:Path = "$m;$u" } elseif ($m) { $env:Path = $m } elseif ($u) { $env:Path = $u }
        Set-Location $R
        & npx --yes cloudflared tunnel --no-autoupdate run --token $Tok 2>&1 | Tee-Object -FilePath $L -Append
      } -ArgumentList $RepoRoot, $tunnelToken, $TunnelLog
      Append-DiscoveryLog -FileName 'discovery-start.log' -Message 'Started DiscoveryTunnel job'
    }
  }
} elseif ($SkipTunnel) {
  Write-Host "Skip tunnel: assuming shared cloudflared serves $AppHostname -> :$Port" -ForegroundColor DarkGray
  Append-DiscoveryLog -FileName 'discovery-start.log' -Message 'SkipTunnel: shared tunnel expected'
}

$publicUrl = "https://$AppHostname/"
Write-HostMeta -PublicUrl $publicUrl -LocalUrl $localUrl
Write-Host ''
Write-Host '============================================================' -ForegroundColor White
Write-Host ' GAMETRACKER DISCOVERY (SIGNALING)' -ForegroundColor Green
Write-Host "   $publicUrl" -ForegroundColor Green
Write-Host "   $localUrl" -ForegroundColor Green
Write-Host '============================================================' -ForegroundColor White
Write-Host "Logs: $SignalLog" -ForegroundColor DarkGray
Write-Host 'Jobs: Get-Job | Receive-Job -Name DiscoverySignal,DiscoveryTunnel -Keep' -ForegroundColor DarkGray
Write-Host ''

Wait-DiscoveryForeground
