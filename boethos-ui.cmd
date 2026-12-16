@echo off
rem boethos launcher: start local server (if needed) and open app-mode window.
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0boethos-open.ps1"
