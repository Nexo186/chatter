@echo off
setlocal
cd /d "%~dp0"

echo === Firebase emulator suites (transport + rules + migration) ===
call npm test
if errorlevel 1 goto fail

echo.
echo === Static smoke suite ===
call npm run test:smoke
if errorlevel 1 goto fail

echo.
echo RESULT: ALL PASSED
exit /b 0

:fail
echo.
echo RESULT: FAILED
exit /b 1
