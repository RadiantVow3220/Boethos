@echo off
rem Wrapper so the tool can be launched by double-click / from a normal shell
rem (full UI Automation coverage). Passes all arguments through.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0ui-find.ps1" %*
