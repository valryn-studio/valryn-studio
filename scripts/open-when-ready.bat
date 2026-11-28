@echo off
rem Opens http://127.0.0.1:3000 in the browser once it answers, without
rem blocking the launcher. Used by start.bat.
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "$u = 'http://127.0.0.1:3000'; for ($i = 0; $i -lt 600; $i++) { try { Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 5 | Out-Null; Start-Process $u; exit } catch { Start-Sleep -Milliseconds 500 } }"
