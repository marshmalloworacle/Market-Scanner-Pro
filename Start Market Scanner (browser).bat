@echo off
rem Runs Market Scanner Pro in your browser - no installer needed. Requires Node.js 22.13 or newer (https://nodejs.org).
title Market Scanner Pro
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
start "" http://127.0.0.1:4780
node --no-warnings server.js
pause
