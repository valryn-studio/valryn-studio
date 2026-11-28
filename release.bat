@echo off
setlocal
echo ===================================================
echo             VALRYN STUDIO - Portable release
echo ===================================================
echo.
rem Builds the zip in release\ (npm run release). Arguments
rem pass through: --skip-build, --no-zip, --ffmpeg <folder>, --chrome <cache>.
rem release.bat --public v0.2.0 publishes to the public repository instead.
rem The build has its own folder, so a running Valryn is left alone.

cd /d "%~dp0"

if not exist node_modules (
    echo Installing dependencies...
    call npm ci
    if errorlevel 1 (
        echo Error installing dependencies.
        pause
        exit /b 1
    )
)

if /i "%~1"=="--public" goto public

call node scripts\release.mjs %*
if errorlevel 1 (
    echo.
    echo The release was not built. The reason is above.
    pause
    exit /b 1
)

echo.
echo Done. The folder and zip are in %~dp0release
pause
exit /b 0

:public
rem release.bat --public v0.2.0 [--push] [--dry-run]: the public repository,
rem one commit per release (scripts/publish.mjs). Only the private repository
rem has the publishing kit.
if not exist scripts\publish.mjs (
    echo Publishing runs only from the private repository.
    pause
    exit /b 1
)
call node scripts\publish.mjs %*
if errorlevel 1 (
    echo.
    echo Nothing was published. The reason is above.
    pause
    exit /b 1
)
echo.
pause
