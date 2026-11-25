# Installs (or removes) the Scheduled Task "Game Servers (signalling)", which starts the game servers behind
# signalling (Pocket Rivals, Mirror Maze, Offroader, RPS, Wobble Wars) and the Pocket Rivals demo bots at every logon,
# the same way the "GameTracker Discovery" task starts the signalling server. It runs
# scripts\RunGameServersHidden.vbs, which runs signaling\start-game-servers.ps1 with no window.
#
# Usage:
#   powershell -File signaling/install-game-servers-startup.ps1              # install or update the task
#   powershell -File signaling/install-game-servers-startup.ps1 -Uninstall   # remove it
param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = 'Game Servers (signalling)'

if ($Uninstall) {
    try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop; "Removed '$taskName'." }
    catch { "No task '$taskName' to remove." }
    return
}

$vbs = Join-Path (Split-Path -Parent $here) 'scripts\RunGameServersHidden.vbs'
if (-not (Test-Path -LiteralPath $vbs)) { throw "Missing $vbs" }

$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wscript.exe" -Argument "`"$vbs`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
# A short pause after logon so Docker Desktop and the network get going first (the supervisors wait anyway).
$trigger.Delay = 'PT45S'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Hours 0) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Starts the game servers behind signalling (Pocket Rivals, Mirror Maze, Offroader, RPS, Wobble Wars) and the Pocket Rivals demo bots at logon.' -Force | Out-Null
"Installed '$taskName': at logon (+45 s) runs $vbs"
