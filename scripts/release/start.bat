@echo off
setlocal EnableDelayedExpansion
rem Valryn Studio, portable. Everything it runs is in this folder: bundled\
rem (node, ffmpeg, chrome, deep-filter, yt-dlp) and the app. Downloaded packs
rem live in packs\. App state is kept in data\ beside it; projects live in their
rem own folders wherever you create them.
echo ===================================================
echo             VALRYN STUDIO
echo ===================================================
echo.

cd /d "%~dp0"

if not exist "bundled\node\node.exe" (
    echo bundled\node\node.exe is missing. Extract the whole archive again.
    pause
    exit /b 1
)

set "VALRYN_PID="
for /f %%p in ('powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $c.OwningProcess }"') do set "VALRYN_PID=%%p"
if defined VALRYN_PID (
    for /f %%n in ('powershell -NoProfile -Command "(Get-Process -Id %VALRYN_PID%).ProcessName"') do set "VALRYN_PROC=%%n"
    if /i not "!VALRYN_PROC!"=="node" (
        echo Port 3000 is used by another program, process %VALRYN_PID%. Close it and run this again.
        pause
        exit /b 1
    )
    echo Valryn is already running, process %VALRYN_PID%.
    choice /c YN /m "Stop it and start a fresh one"
    if errorlevel 2 exit /b 2
    taskkill /PID %VALRYN_PID% /T /F >nul
    echo Stopped the running server.
    echo.
)

set "HOSTNAME=127.0.0.1"
set "PORT=3000"
set "NODE_ENV=production"
set "PATH=%~dp0bundled\node;%PATH%"

echo Starting Valryn Studio at http://127.0.0.1:3000 ...
echo The browser opens once the first page is ready. Close this window to stop Valryn.
call scripts\open-when-ready.bat
"bundled\node\node.exe" server.js
pause
