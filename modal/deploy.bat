@echo off
chcp 65001 >nul
set PYTHONIOENCODING=utf-8
set PYTHONUTF8=1
setlocal

echo ==================================================================
echo      Valryn Studio - Deploying the ComfyUI Service to Modal
echo             Target: NVIDIA RTX PRO 6000 (sm_120)
echo ==================================================================
echo.

REM Invoked as `python -m modal`, not the `modal` console script. The .exe shims
REM in .venv\Scripts embed the absolute path they were built at, so they fail with
REM "uv trampoline failed to canonicalize script path" once the checkout moves -
REM for instance after the folder is moved or renamed.
REM Running the module bypasses the shim entirely. `uv sync` rebuilds the shims
REM if you want them working too.
REM
REM This file is pure ASCII on purpose: cmd.exe reads a .bat by byte offset, and
REM after chcp 65001 any stray multibyte or control character desynchronises it.
where uv >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    uv run python -m modal deploy modal_app.py
) else (
    python -m modal deploy modal_app.py
)

echo.
echo ==================================================================
pause
