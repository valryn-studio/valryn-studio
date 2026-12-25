@echo off
setlocal DisableDelayedExpansion
rem Backs up what cannot be downloaded or rebuilt into valryn-studio.7z,
rem beside this folder, or in the folder given: backup.bat "E:\Backups"
rem Project folders (films) live elsewhere and are not included.

set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"
for %%I in ("%ROOT%") do set "NAME=%%~nxI"
for %%I in ("%ROOT%\..") do set "PARENT=%%~fI"
set "DEST=%~1"
if not defined DEST set "DEST=%PARENT%"
if "%DEST:~-1%"=="\" set "DEST=%DEST:~0,-1%"
set "OUT=%DEST%\valryn-studio.7z"
set "NEW=%DEST%\valryn-studio.new.7z"
set "CODE="
set "MADE="

set "ZIP=%ProgramFiles%\7-Zip\7z.exe"
if not exist "%ZIP%" (
    echo 7-Zip was not found at "%ZIP%".
    goto fail
)
if not exist "%DEST%\" (
    echo The folder "%DEST%" does not exist.
    goto fail
)

rem The database is only copied whole while nothing is writing to it.
netstat -ano -p TCP | findstr /R /C:"127\.0\.0\.1:3000 .*LISTENING" >nul
if not errorlevel 1 (
    echo Valryn is running. Close it first, then run this again.
    goto fail
)

if exist "%NEW%" del "%NEW%"
echo Backing up %ROOT%
echo        to %OUT%
echo.
set "MADE=1"
pushd "%PARENT%"
"%ZIP%" a -t7z -mx=5 "%NEW%" "%NAME%" ^
  "-x!%NAME%\node_modules" ^
  "-x!%NAME%\packs" ^
  "-x!%NAME%\.next" ^
  "-x!%NAME%\.next-prod" ^
  "-x!%NAME%\.next-build" ^
  "-x!%NAME%\.next-release" ^
  "-x!%NAME%\release" ^
  "-x!%NAME%\temp" ^
  "-x!%NAME%\data\cache" ^
  "-x!%NAME%\modal\.venv" ^
  "-x!%NAME%\modal\.uv-python" ^
  "-x!%NAME%\modal\.uv-cache" ^
  "-x!%NAME%\modal\.uv-venv" ^
  "-xr!__pycache__" "-xr!.pytest_cache"
set "CODE=%errorlevel%"
popd
if not "%CODE%"=="0" (
    echo 7-Zip reported a problem. Any earlier backup was left as it was.
    goto fail
)

echo.
echo Checking the archive...
"%ZIP%" t "%NEW%" >nul
if errorlevel 1 (
    del "%NEW%"
    echo The new archive failed its check. Any earlier backup was left as it was.
    goto fail
)
move /Y "%NEW%" "%OUT%" >nul
if errorlevel 1 (
    echo Could not replace "%OUT%". The new backup is "%NEW%".
    goto fail
)

echo.
echo Done: %OUT%
echo It holds your provider keys and settings, so keep it private.
pause
exit /b 0

:fail
rem A finished archive that could not replace the old one is kept, also by a later run that stops early.
if defined MADE if exist "%NEW%" if not "%CODE%"=="0" del "%NEW%"
echo.
echo Backup not made.
pause
exit /b 1
