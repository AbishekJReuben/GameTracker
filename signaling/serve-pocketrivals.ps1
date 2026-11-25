param(
    [ValidateSet('Start','Run','Stop','Status')][string]$Action = 'Status',
    [string]$GameTrackerRoot = (Split-Path -Parent $PSScriptRoot),
    [int]$Port = 7370
)
# Pocket Rivals demo server: the Pocket Rivals stack (Nakama behind its edge, in Docker on this PC, loopback port 7370)
# exposed through an isolated Cloudflare quick tunnel. Its current address is published at
# https://discovery.chilloutgamestudio.com/pocketrivals.json, which the Pocket Rivals demo build reads at every start,
# so a new tunnel address needs no new build. Same supervisor pattern as serve-wobblewars.ps1, without a server
# process of its own: the stack is started with `node scripts/stack.mjs up` in the Pocket Rivals repository.
$ErrorActionPreference='Stop'
$runtime=Join-Path (Split-Path -Parent $PSCommandPath) 'pocketrivals-runtime'
[void][IO.Directory]::CreateDirectory($runtime)
$stateFile=Join-Path $runtime 'server-state.json'
$stopFile=Join-Path $runtime 'stop.request'
$cloudExe=(Get-Command cloudflared.exe).Source
$manifestFile=Join-Path $GameTrackerRoot 'signaling\static\pocketrivals.json'
$owner='pocketrivals-demo-v1'
function Save-JsonAtomic($path,$value) {
    $temporary=$path+'.tmp'
    [IO.File]::WriteAllText($temporary,($value|ConvertTo-Json -Depth 8),[Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $path -Force
}
function Read-State {
    if(Test-Path -LiteralPath $stateFile){return Get-Content -LiteralPath $stateFile -Raw|ConvertFrom-Json}
    return $null
}
function Is-Owned($record) {
    if(-not $record){return $false}
    $process=Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if(-not $process){return $false}
    try {
        return [IO.Path]::GetFullPath($process.Path) -eq [IO.Path]::GetFullPath($record.path) -and
            [math]::Abs(($process.StartTime.ToUniversalTime()-([datetime]$record.started).ToUniversalTime()).TotalMilliseconds) -lt 1.0
    } catch {return $false}
}
function Record-Process($process) {
    $newId=$process.Id
    for($attempt=0;$attempt -lt 20;$attempt++) {
        $process=Get-Process -Id $newId -ErrorAction Stop
        if($process.Path){break}
        Start-Sleep -Milliseconds 50
    }
    if(-not $process.Path){throw "Cannot verify newly launched process $newId"}
    return @{pid=$process.Id;path=$process.Path;started=$process.StartTime.ToUniversalTime().ToString('o')}
}
function Stop-Owned($record) {
    if(Is-Owned $record){Stop-Process -Id $record.pid -ErrorAction SilentlyContinue}
}
function Stack-Healthy {
    try {return (Invoke-WebRequest -Uri "http://127.0.0.1:$Port/healthz" -TimeoutSec 4 -UseBasicParsing).StatusCode -eq 200} catch {return $false}
}
$existing=Read-State
if($Action -eq 'Status') {
    if($existing){
        $running=(Is-Owned $existing.supervisor)
        $tunnelRunning=(Is-Owned $existing.tunnel)
        $existing|Add-Member -NotePropertyName supervisor_running -NotePropertyValue $running -Force
        $existing|Add-Member -NotePropertyName tunnel_running -NotePropertyValue $tunnelRunning -Force
        $existing|Add-Member -NotePropertyName stack_healthy -NotePropertyValue (Stack-Healthy) -Force
        if(-not $running){$existing.state='stopped'}
        elseif(-not $tunnelRunning){$existing.state='recovering'}
        $existing|ConvertTo-Json -Depth 8
    }else{'{"state":"stopped"}'}
    exit
}
if($Action -eq 'Stop') {
    [IO.File]::WriteAllText($stopFile,'stop')
    if($existing -and $existing.owner -eq $owner){Stop-Owned $existing.tunnel;Stop-Owned $existing.supervisor}
    Save-JsonAtomic $stateFile @{owner=$owner;state='stopped'}
    exit
}
if($Action -eq 'Start') {
    if($existing -and $existing.owner -eq $owner -and (Is-Owned $existing.supervisor)) {
        $existing|ConvertTo-Json -Depth 8;exit
    }
    if(Test-Path -LiteralPath $stopFile){Remove-Item -LiteralPath $stopFile}
    $pwsh=(Get-Process -Id $PID).Path
    $arguments=@('-NoProfile','-File',('"'+$PSCommandPath+'"'),'-Action','Run','-GameTrackerRoot',('"'+$GameTrackerRoot+'"'),'-Port',$Port)
    $supervisor=Start-Process -FilePath $pwsh -ArgumentList $arguments -WorkingDirectory $runtime -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtime 'supervisor.log') -RedirectStandardError (Join-Path $runtime 'supervisor.error.log')
    @{owner=$owner;supervisor=Record-Process $supervisor;state='starting'}|ConvertTo-Json -Depth 5
    exit
}
if($existing -and $existing.owner -eq $owner -and (Is-Owned $existing.supervisor) -and $existing.supervisor.pid -ne $PID){throw 'Owned supervisor is already running.'}
$supervisorRecord=Record-Process (Get-Process -Id $PID)
$tunnelRecord=$null
$endpoint=''
$waiting=$false
try {
    while(-not (Test-Path -LiteralPath $stopFile)) {
        if(-not (Stack-Healthy)) {
            # The stack is down (Docker not started yet, or restarting): wait for it before opening a tunnel to nothing.
            Save-JsonAtomic $stateFile @{owner=$owner;state='waiting-for-stack';supervisor=$supervisorRecord;tunnel=$tunnelRecord;port=$Port}
            $waiting=$true
            Start-Sleep -Seconds 5
            continue
        }
        if($waiting -and $endpoint -and (Is-Owned $tunnelRecord)) {
            # The stack is back and the tunnel never went away: say so again (the address did not change).
            Save-JsonAtomic $stateFile @{owner=$owner;state='online';supervisor=$supervisorRecord;tunnel=$tunnelRecord;port=$Port;endpoint=$endpoint;discovery='https://discovery.chilloutgamestudio.com/pocketrivals.json'}
        }
        $waiting=$false
        if(-not (Is-Owned $tunnelRecord)) {
            $tunnelLog=Join-Path $runtime 'tunnel.log'
            # An isolated quick tunnel: never inherit the named discovery tunnel's credentials.
            $savedTunnelToken=[Environment]::GetEnvironmentVariable('CLOUDFLARED_TUNNEL_TOKEN','Process')
            try {
                [Environment]::SetEnvironmentVariable('CLOUDFLARED_TUNNEL_TOKEN',$null,'Process')
                $tunnel=Start-Process -FilePath $cloudExe -ArgumentList @('tunnel','--url',"http://127.0.0.1:$Port",'--no-autoupdate') -WorkingDirectory $runtime -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtime 'tunnel.stdout.log') -RedirectStandardError $tunnelLog
            } finally {
                [Environment]::SetEnvironmentVariable('CLOUDFLARED_TUNNEL_TOKEN',$savedTunnelToken,'Process')
            }
            $tunnelRecord=Record-Process $tunnel
            Save-JsonAtomic $stateFile @{owner=$owner;state='connecting';supervisor=$supervisorRecord;tunnel=$tunnelRecord;port=$Port}
            $public=''
            for($attempt=0;$attempt -lt 90;$attempt++) {
                if(Test-Path -LiteralPath $stopFile){break}
                if(-not (Is-Owned $tunnelRecord)){break}
                if(Test-Path -LiteralPath $tunnelLog) {
                    $logText=Get-Content -LiteralPath $tunnelLog -Raw -ErrorAction SilentlyContinue
                    if($logText) {
                        $match=[regex]::Match($logText,'https://[a-z0-9-]+\.trycloudflare\.com')
                        if($match.Success){$public=$match.Value;break}
                    }
                }
                Start-Sleep -Seconds 1
            }
            if($public) {
                $healthy=$false
                # A quick tunnel's hostname takes a while to reach DNS; a lookup made too early is remembered as
                # "no such name" by resolvers on the way: wait before the first probe, then be patient.
                Start-Sleep -Seconds 12
                for($attempt=0;$attempt -lt 45;$attempt++) {
                    if(Test-Path -LiteralPath $stopFile){break}
                    if(-not (Is-Owned $tunnelRecord)){break}
                    try {
                        if((Invoke-WebRequest -Uri ($public+'/healthz') -TimeoutSec 5 -UseBasicParsing).StatusCode -eq 200){$healthy=$true;break}
                    } catch {}
                    Start-Sleep -Seconds 3
                }
                if($healthy) {
                    $hostName=([Uri]$public).Host
                    if(Test-Path -LiteralPath $manifestFile) {
                        $prior=Get-Content -LiteralPath $manifestFile -Raw|ConvertFrom-Json
                        if($prior.owner -ne $owner){throw 'Refusing to replace another owner''s discovery manifest.'}
                    }
                    # The discovery server serves this file live: no restart, no credential, no session touched.
                    Save-JsonAtomic $manifestFile @{owner=$owner;protocol=1;apiBaseUrl=$public;nakamaScheme='https';nakamaHost=$hostName;nakamaPort=443;generation=[guid]::NewGuid().ToString();updated_utc=[datetime]::UtcNow.ToString('o');temporary_transport=$true}
                    $endpoint=$public
                    Save-JsonAtomic $stateFile @{owner=$owner;state='online';supervisor=$supervisorRecord;tunnel=$tunnelRecord;port=$Port;endpoint=$public;discovery='https://discovery.chilloutgamestudio.com/pocketrivals.json'}
                } else {Stop-Owned $tunnelRecord;$tunnelRecord=$null}
            } else {Stop-Owned $tunnelRecord;$tunnelRecord=$null}
        }
        Start-Sleep -Seconds 4
    }
} finally {
    Stop-Owned $tunnelRecord
    Save-JsonAtomic $stateFile @{owner=$owner;state='stopped';tunnel=$tunnelRecord;supervisor=$supervisorRecord}
}
