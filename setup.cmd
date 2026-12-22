@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it, open a new window and run setup again:
  echo   winget install --id OpenJS.NodeJS --exact
) else (
  node setup.js
)
pause
