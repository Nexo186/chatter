@echo off
setlocal
cd /d "%~dp0"

echo Deploying hosting + Firestore rules to Firebase...
call npx firebase deploy %*
if errorlevel 1 (
  echo.
  echo Deploy failed. Make sure you ran: npx firebase login
  pause
  exit /b 1
)
echo.
echo Done.
pause
