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

rem Settings downloads a new version into .update\ and it is swapped in here,
rem while nothing runs. The swap replaces this file too, and cmd reads a .bat as
rem it goes, so the block below, read whole, must be the last thing it runs.
:update
if exist ".update\apply.mjs" if exist ".update\node.exe" (
    ".update\node.exe" ".update\apply.mjs"
    if errorlevel 77 goto updatefailed
    if errorlevel 76 goto askback
    if errorlevel 75 (
        call ".\start.bat"
        exit /b
    )
    if errorlevel 1 goto updatefailed
    rem Killed or crashed: Windows gives those a negative code.
    if not errorlevel 0 goto updatefailed
)
goto launch

:askback
echo.
echo The new version was started before but did not finish starting.
choice /c YN /m "Go back to the previous version (N tries the new one again)"
if errorlevel 2 goto launch
if not errorlevel 1 goto updatefailed
(
    ".update\node.exe" ".update\apply.mjs" rollback
    if errorlevel 76 goto updatefailed
    if errorlevel 75 (
        call ".\start.bat"
        exit /b
    )
    goto updatefailed
)

:updatefailed
pause
exit /b 1

:launch
if not exist "bundled\node\node.exe" (
    echo bundled\node\node.exe is missing. Extract the whole archive again.
    pause
    exit /b 1
)

set "HOSTNAME=127.0.0.1"
set "PORT=3000"
set "NODE_ENV=production"
set "PATH=%~dp0bundled\node;%PATH%"
rem Tells the server that exiting with 75 starts it again.
set "VALRYN_LAUNCHER=1"

echo Starting Valryn Studio at http://127.0.0.1:3000 ...
echo Close this window to stop Valryn.
rem After a restart from Settings, the page already open reloads itself.
if not defined VALRYN_RESTARTED call scripts\open-when-ready.bat
"bundled\node\node.exe" server.js
if errorlevel 75 if not errorlevel 76 (
    set "VALRYN_RESTARTED=1"
    goto update
)
rem A new version that stopped before it was up: offer the previous one now.
if exist ".update\swapped.json" if exist ".update\node.exe" (
    ".update\node.exe" ".update\apply.mjs" stopped
    if errorlevel 76 if not errorlevel 77 goto askback
)
rem One line: another window may install an update, replacing this file, while this one waits.
pause & exit /b
