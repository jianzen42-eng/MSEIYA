@echo off
setlocal
set "SCRIPT=%~dp0rescue.mjs"
set "NODE="
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE for %%N in (node.exe) do set "NODE=%%~$PATH:N"
if not defined NODE (
  echo.
  echo   Node.js was not found. Install Node 24 from https://nodejs.org/
  echo.
  pause
  exit /b 1
)
"%NODE%" "%SCRIPT%" open
if errorlevel 1 (
  echo.
  echo   Rescue failed to start. Send the lines above to DSH.
  pause
  exit /b 1
)
