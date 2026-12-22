@echo off
rem Runs the bot in this window. Close the window or press Ctrl+C to stop it.
cd /d "%~dp0"
node --env-file-if-exists=.env index.js
pause
