@echo off
cd /d "%~dp0"
if not exist data md data
rem Stop-ScheduledTask ends only conhost, this script's parent, and would leave the bot running. This waits for that and then ends the rest (taskkill needs its own console, the shared one is gone).
start "" /b powershell -NoProfile -Command "$c = (Get-CimInstance Win32_Process -Filter ProcessId=$PID).ParentProcessId; $p = (Get-CimInstance Win32_Process -Filter ProcessId=$c).ParentProcessId; Wait-Process -Id $p; Start-Process taskkill -WindowStyle Hidden -ArgumentList '/pid', $c, '/T', '/F'"
:loop
rem shortcut: data\echo.log is never trimmed, delete it by hand (bot stopped) if it gets big
node --env-file-if-exists=.env index.js >> data\echo.log 2>&1
rem 120 s: Discord resets the token after 1000 logins a day, so a crash loop must stay under that. ping, because timeout needs a console.
ping -n 121 127.0.0.1 >nul
goto loop
