@echo off
rem Used by start.bat: frees port 3000 and installs dependencies.
rem Exits 1 on an error (already reported) and 2 when the user keeps the
rem running server.
rem
rem The database is NOT migrated here. It is migrated by the server itself at
rem start-up (instrumentation.ts), because this step ran `npm run db:migrate`,
rem which runs through tsx - a devDependency. A release archive installed with
rem `npm ci --omit=dev` has no tsx, so this step failed before the server ever
rem started. `npm run db:migrate` still exists for development.
setlocal EnableDelayedExpansion
cd /d "%~dp0.."

rem A second server cannot share port 3000. If Valryn is already running, the
rem old one would keep serving the browser and the API with its old queue worker,
rem so it is stopped first, after asking.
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

if not exist node_modules (
    echo Installing dependencies...
    call npm install
    if %errorlevel% neq 0 (
        echo Error installing dependencies.
        pause
        exit /b %errorlevel%
    )
) else (
    echo Dependencies found.
)

exit /b 0
