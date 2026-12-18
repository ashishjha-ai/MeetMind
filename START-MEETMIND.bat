@echo off
title MeetMind Backend
cd /d "%~dp0"
echo ============================================
echo   MeetMind backend - starting...
echo   Keep this window OPEN while using MeetMind.
echo ============================================
echo.

if not exist "package.json" goto :wrongfolder
if not exist "start.py" goto :wrongfolder

where node >nul 2>nul
if errorlevel 1 goto :nonode

set "PYLAUNCHER="
where py >nul 2>nul
if not errorlevel 1 set "PYLAUNCHER=py -3"
if not defined PYLAUNCHER (
  where python >nul 2>nul
  if errorlevel 1 goto :nopython
  set "PYLAUNCHER=python"
)

if not exist "node_modules" (
  echo [1/5] Installing Node packages - first time only, please wait...
  call npm install
  if errorlevel 1 goto :failed
) else (
  echo [1/5] Node packages already installed.
)

if not exist ".venv\Scripts\python.exe" (
  echo [2/5] Creating Python environment - first time only...
  %PYLAUNCHER% -m venv .venv
  if errorlevel 1 goto :failed
) else (
  echo [2/5] Python environment already exists.
)

call ".venv\Scripts\activate.bat"

python -c "import faster_whisper, av; assert int(av.__version__.split('.')[0]) < 19" >nul 2>nul
if errorlevel 1 (
  echo [3/5] Installing Python packages - first time this can take a few minutes...
  python -m pip install --upgrade pip
  pip install -r server\requirements.txt
  if errorlevel 1 goto :failed
) else (
  echo [3/5] Python packages already installed.
)

if not exist "server\.env" (
  copy "server\.env.example" "server\.env" >nul
  echo [4/5] Created server\.env from the example file.
) else (
  echo [4/5] server\.env already exists.
)

if not exist "dist\manifest.json" (
  echo [5/5] Building the extension - first time only...
  call npm run build
  if errorlevel 1 goto :failed
) else (
  echo [5/5] Extension already built in the dist folder.
)

where ollama >nul 2>nul
if errorlevel 1 (
  echo.
  echo NOTE: Ollama was not found. For local AI, install Ollama and run:
  echo   ollama pull qwen2.5:3b
  echo Or add your NVIDIA key in MeetMind AI Settings instead.
)

echo.
echo Starting MeetMind backend now...
echo When it says both services are up, open your meeting tab
echo and click the MeetMind icon. Press Ctrl+C here to stop.
echo.
python start.py
echo.
echo MeetMind backend stopped.
pause
exit /b 0

:wrongfolder
echo ERROR: This file must stay inside the MeetMind project folder
echo ^(the folder that has package.json and start.py^).
echo Move START-MEETMIND.bat there and double-click it again.
pause
exit /b 1

:nonode
echo ERROR: Node.js is not installed.
echo Install it from https://nodejs.org ^(LTS version^), then run this file again.
pause
exit /b 1

:nopython
echo ERROR: Python is not installed.
echo Install Python 3.10 or newer from https://www.python.org/downloads/
echo During install, tick "Add Python to PATH". Then run this file again.
pause
exit /b 1

:failed
echo.
echo ERROR: A step above failed. Read the message above this line.
echo Fix that one thing, then double-click START-MEETMIND.bat again.
pause
exit /b 1
