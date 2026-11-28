@echo off
chcp 65001 >nul
set PYTHONIOENCODING=utf-8
set PYTHONUTF8=1
setlocal enabledelayedexpansion

echo ==================================================================
echo         Valryn Studio - MiniMax H3 Installation and Setup
echo ==================================================================
echo.

:: Check for uv or python
where uv >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo [1/4] Found uv package manager.
    set RUNNER=uv run
    echo [2/4] Syncing virtual environment and installing dependencies...
    uv sync
) else (
    where python >nul 2>&1
    if %ERRORLEVEL% EQU 0 (
        echo [1/4] Found Python.
        set RUNNER=python
        echo [2/4] Installing dependencies via pip...
        pip install -r requirements.txt
    ) else (
        echo [Error] Neither 'uv' nor 'python' was found in PATH.
        echo Please install Python 3.10+ or uv from https://docs.astral.sh/uv/
        pause
        exit /b 1
    )
)

echo.
echo [3/4] Checking Modal authentication...
%RUNNER% modal profile list >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo [Notice] Modal credentials not configured yet.
    echo Please run: modal token set --token-id ^<TOKEN_ID^> --token-secret ^<TOKEN_SECRET^>
    echo Or run: modal token new
    echo.
) else (
    echo Modal credentials verified.
)

echo.
echo ==================================================================
echo Setup completed successfully!
echo.
echo Next Steps:
echo   1. Download model weights:  run download-models.bat
echo   2. Deploy to Modal:         run deploy.bat
echo ==================================================================
echo.
pause
