@echo off
setlocal
pushd "%~dp0" || exit /b 1
echo Checking DSH Rescue with temporary test profiles...
node --version || goto failed
call npm run check || goto failed
call npm test || goto failed
echo PASS - The automated checks passed. See WINDOWS-CHECK.md for desktop checks.
popd
pause
exit /b 0
:failed
echo FAIL - Do not install yet. See the error above.
popd
pause
exit /b 1
