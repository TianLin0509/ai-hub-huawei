@echo off
rem Claude Code stand-in for isolated tests: --print goes to the Node replay, the terminal session to the PTY fake.
rem The Hub always passes --print as the first argument (main/ask-aside/service.js buildArgs); only that is checked.
if "%~1"=="--print" (
  node "%~dp0claude-print-replay.js" %*
  exit /b %errorlevel%
)
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0..\fake-claude.ps1" %*
