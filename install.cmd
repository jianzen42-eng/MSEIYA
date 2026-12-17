@echo off
setlocal
node "%~dp0install.mjs" %*
if errorlevel 1 (
  echo.
  echo Install failed. See the message above.
  pause
  exit /b 1
)
echo.
pause
