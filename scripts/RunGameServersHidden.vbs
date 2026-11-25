Option Explicit

' Task Scheduler entry point for "Game Servers (signalling)": runs signaling\start-game-servers.ps1 with no window.
Dim shell, fso, scriptDir, psScript, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = fso.GetParentFolderName(scriptDir) & "\signaling\start-game-servers.ps1"

command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & psScript & """"

' 0 = hidden window, False = do not wait
shell.Run command, 0, False
