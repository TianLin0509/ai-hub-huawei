@echo off
rem --help / --version answered here so the Hub capability probe (4 s timeout) is fast even on a busy machine.
if "%~1"=="--help" (type "%~dp0codeagent-help.txt" & exit /b 0)
if "%~1"=="--version" (echo 1.2615.02.01 & exit /b 0)
set F1_PERSONA=codeagent
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude-f1.ps1" %*
