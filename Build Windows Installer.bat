@echo off
rem Builds "Market Scanner Pro Setup.exe" on Windows. Needs Node.js 22.13+ and an internet connection (first time only).
title Build Market Scanner Pro installer
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
echo Installing build tools (takes a few minutes the first time)...
call npm install
if errorlevel 1 goto fail
echo Building the installer...
call npm run dist
if errorlevel 1 goto fail
echo.
echo Done. Your installer is in the "dist" folder.
explorer dist
pause
exit /b 0
:fail
echo.
echo Something went wrong. Scroll up to see the message, or send me a screenshot.
pause
exit /b 1
