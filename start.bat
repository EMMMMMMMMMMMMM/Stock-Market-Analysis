@echo off
title StockRadar
cd /d "%~dp0"

if not exist node_modules (
  echo First-time setup: installing concurrently...
  call npm install
)

echo Starting server + app in this window (Ctrl+C to stop both)...
echo.
npm run dev
pause
