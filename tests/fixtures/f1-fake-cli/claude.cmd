@echo off
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude-f1.ps1" %*
