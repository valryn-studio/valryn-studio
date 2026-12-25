@echo off
setlocal EnableDelayedExpansion
echo ===================================================
echo                   VALRYN STUDIO
echo ===================================================
echo.

cd /d "%~dp0"

call scripts\launch-prepare.bat
if errorlevel 1 exit /b

echo Checking the production build...
call node scripts\prod.mjs build
if errorlevel 1 (
    echo The build failed. The reason is above.
    pause
    exit /b 1
)

echo Starting Valryn Studio at http://127.0.0.1:3000 ...
echo Code edits apply after the next launch, which rebuilds.
echo The browser opens once the first page is ready.
call scripts\open-when-ready.bat
call node scripts\prod.mjs start
pause
