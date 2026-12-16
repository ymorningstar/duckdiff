@echo off
setlocal
cd /d "%~dp0"
if not exist "%~dp0node.exe" (
  echo node.exe is missing from this folder. Re-download the release archive.
  pause
  exit /b 1
)
echo Starting duckdiff on http://127.0.0.1:4173/ ...
"%~dp0node.exe" "%~dp0server.mjs" %*
if errorlevel 1 pause
