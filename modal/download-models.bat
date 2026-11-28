@echo off
chcp 65001 >nul
set PYTHONIOENCODING=utf-8
set PYTHONUTF8=1
setlocal

echo ==================================================================
echo         Valryn Studio - Model Cache Synchronization
echo ==================================================================
echo.

REM `python -m modal`, not the `modal` shim - see the note in deploy.bat.
where uv >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    uv run python -m modal run modal_app.py::download_models
) else (
    python -m modal run modal_app.py::download_models
)

echo.
echo ==================================================================
pause
